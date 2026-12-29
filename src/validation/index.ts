import { createHash } from 'crypto'
import { FastifyError, FastifyReply, FastifyRequest, HookHandlerDoneFunction } from 'fastify'
import { ReplyError as RedisError } from 'ioredis'
import { Adapter, AdapterEndpoint, EndpointGenerics } from '../adapter'
import { BID_ASK_PARAM, INVERSION_PARAM, validateBidAskRequestConfig } from '../adapter/bid-ask'
import { InversionRequestConfig, validateInversionRequestConfig } from '../adapter/inverse'
import { calculateCacheKey } from '../cache'
import { CMD_SENT_STATUS, recordRedisCommandMetric } from '../metrics'
import { getMetricsMeta } from '../metrics/util'
import { censorLogs, makeLogger } from '../util'
import {
  AdapterMiddlewareBuilder,
  AdapterRequest,
  AdapterRequestBody,
  AdapterRequestContext,
} from '../util/types'
import { AdapterError, AdapterInputError, AdapterTimeoutError } from './error'
import {
  EmptyInputParameters,
  InputParametersDefinition,
  TypeFromDefinition,
  validateOverrides,
} from './input-params'
export { InputParameters } from './input-params'

const errorCatcherLogger = makeLogger('ErrorCatchingMiddleware')

type RequestFlags = { inversion?: InversionRequestConfig; bidAsk?: boolean }
const throwInputError = (message: string): never => {
  throw new AdapterInputError({ statusCode: 400, message })
}

const getRequestFlags = (
  endpoint: AdapterEndpoint<EndpointGenerics>,
  data: Record<string, unknown>,
): RequestFlags => {
  const rawInversion = data[INVERSION_PARAM]
  const inversion =
    rawInversion === undefined ? undefined : validateInversionRequestConfig(rawInversion)
  if (inversion?.enabled && !endpoint.inversionTransform) {
    throwInputError(`Endpoint "${endpoint.name}" does not support inversion`)
  }
  const rawBidAsk = data[BID_ASK_PARAM]
  const bidAsk = rawBidAsk === undefined ? undefined : validateBidAskRequestConfig(rawBidAsk)
  if (bidAsk && !endpoint.supportsBidAsk) {
    throwInputError(`Endpoint "${endpoint.name}" does not support bidAsk`)
  }
  return { inversion, bidAsk }
}

const RESERVED_FLAG_NAMES = [INVERSION_PARAM, BID_ASK_PARAM] as const
// Reject case variants before validateInput drops unknown keys, instead of serving the raw feed.
const assertNoCaseVariantFlags = (data: Record<string, unknown>): void => {
  const key = Object.keys(data).find((name) =>
    RESERVED_FLAG_NAMES.some(
      (reserved) => reserved !== name && reserved.toLowerCase() === name.toLowerCase(),
    ),
  )
  if (!key) {
    return
  }
  const canonical = RESERVED_FLAG_NAMES.find((name) => name.toLowerCase() === key.toLowerCase())
  throwInputError(`[Param: ${key}] is not a valid name; use "${canonical}"`)
}

const assertFlagSupported = (
  endpoint: AdapterEndpoint<EndpointGenerics>,
  transportName: string,
  flag: 'inversion' | 'bidAsk',
): void => {
  const transport = endpoint.transportRoutes.get(transportName)
  const supported = flag === 'inversion' ? transport?.supportsInversion : transport?.supportsBidAsk
  if (!supported || transport?.foregroundExecute) {
    throwInputError(`Transport "${transportName}" does not support ${flag}`)
  }
  if (endpoint.cacheKeyGenerator) {
    throwInputError(
      `Endpoint "${endpoint.name}" cannot use ${flag} with a custom cacheKeyGenerator: keys may not distinguish variants`,
    )
  }
}

const assertRequestFlagsSupported = (
  endpoint: AdapterEndpoint<EndpointGenerics>,
  transportName: string,
  flags: RequestFlags,
): void => {
  for (const flag of ['inversion', 'bidAsk'] as const) {
    const active = flag === 'inversion' ? flags.inversion?.enabled : flags.bidAsk
    if (active) {
      assertFlagSupported(endpoint, transportName, flag)
    }
  }
}

export const validatorMiddleware: AdapterMiddlewareBuilder =
  (adapter: Adapter) =>
  (rawRequest: FastifyRequest, reply: FastifyReply, done: HookHandlerDoneFunction) => {
    const req = rawRequest as AdapterRequest<EmptyInputParameters>

    if (req.headers['content-type'] !== 'application/json') {
      throw new AdapterInputError({
        message: 'Content type not "application/json", returning 400',
        statusCode: 400,
      })
    }

    // We can restrict usage of the raw request body everywhere in the framework
    // by setting its type to EmptyBody, and we cast here (and only here)
    const requestBody = req.body as unknown as AdapterRequestBody

    // Assign empty object to data if it does not exist in the request
    requestBody.data = requestBody.data ?? {}

    // Make endpoints case insensitive
    const endpointParam =
      requestBody.endpoint?.toLowerCase() ||
      requestBody.data?.endpoint?.toLowerCase() ||
      adapter.defaultEndpoint
    if (!endpointParam) {
      throw new AdapterInputError({
        message: `Request body does not specify an endpoint, and there is no default endpoint configured for this adapter.`,
        statusCode: 400,
      })
    }

    const endpoint = adapter.endpointsMap[endpointParam]
    if (!endpoint) {
      throw new AdapterInputError({
        message: `Adapter does not have a "${endpointParam}" endpoint.`,
        statusCode: 404,
      })
    }

    const rawData = requestBody.data as Record<string, unknown>
    assertNoCaseVariantFlags(rawData)
    const { inversion: inversionConfig, bidAsk } = getRequestFlags(endpoint, rawData)
    const hasFlags = inversionConfig?.enabled === true || bidAsk === true

    // Validate the incoming data and normalize
    validateOverrides(requestBody.data)
    const validatedData = endpoint.inputParameters.validateInput(requestBody.data)

    req.requestContext = {
      cacheKey: '',
      data: validatedData,
      endpointName: endpoint.name,
      requestEndpointName: endpointParam,
      requestBidAsk: bidAsk,
    } as AdapterRequestContext<TypeFromDefinition<InputParametersDefinition>>

    // We do it afterwards so the custom routers can have a request with a requestContext fulfilled (sans transportName, ofc)
    req.requestContext.transportName = endpoint.getTransportNameForRequest(
      req,
      adapter.config.settings,
    )

    assertRequestFlagsSupported(endpoint, req.requestContext.transportName, {
      inversion: inversionConfig,
      bidAsk,
    })

    // Custom input validation defined in the EA
    const error =
      endpoint.customInputValidation && endpoint.customInputValidation(req, adapter.config.settings)

    if (error) {
      throw error
    }

    // Run any request transforms that might have been defined in the adapter.
    // This is the last time modifications are supposed to happen to the request.
    endpoint.runRequestTransforms(req, adapter.config.settings)

    // Attach after transforms so adapter transforms cannot drop or forward it to the provider.
    const contextData = req.requestContext.data as Record<string, unknown>
    if (inversionConfig?.enabled) {
      contextData[INVERSION_PARAM] = { enabled: true }
    }
    if (bidAsk) {
      contextData[BID_ASK_PARAM] = true
    }

    if (
      adapter.config.settings.METRICS_ENABLED &&
      adapter.config.settings.EXPERIMENTAL_METRICS_ENABLED
    ) {
      // Add metrics meta which includes feedId to the request
      // Perform after overrides to maintain consistent Feed IDs across the same adapter
      const metrics = getMetricsMeta(
        {
          inputParameters: endpoint.inputParameters,
          adapterSettings: adapter.config.settings,
        },
        hasFlags ? req.requestContext.data : validatedData,
      )
      req.requestContext = { ...req.requestContext, meta: { metrics } }
    }

    // Now that all the transformations have been applied, all that's left is calculating the cache key
    if (endpoint.cacheKeyGenerator) {
      let cacheKey = endpoint.cacheKeyGenerator(req.requestContext.data)
      if (cacheKey.length > adapter.config.settings.MAX_COMMON_KEY_SIZE) {
        errorCatcherLogger.warn(
          `Generated custom cache key for adapter request is bigger than the MAX_COMMON_KEY_SIZE and will be truncated`,
        )
        const shasum = createHash('sha1')
        shasum.update(cacheKey)
        cacheKey = shasum.digest('base64')
      }

      const cachePrefix = adapter.config.settings.CACHE_PREFIX
        ? `${adapter.config.settings.CACHE_PREFIX}-`
        : ''

      req.requestContext.cacheKey = `${cachePrefix}${cacheKey}`
    } else {
      const transportName = req.requestContext.transportName
      req.requestContext.cacheKey = calculateCacheKey({
        data: req.requestContext.data,
        adapterName: adapter.name,
        endpointName: endpoint.name,
        transportName,
        adapterSettings: adapter.config.settings,
      })
    }

    done()
  }

export const errorCatchingMiddleware = (err: Error, req: FastifyRequest, res: FastifyReply) => {
  // Add adapter or generic error to request meta for metrics use
  // There's a chance we have no request context if there was an error during input validation,
  // but we still want to include error in meta for metrics
  if (req.requestContext) {
    req.requestContext.meta = { ...req.requestContext?.meta, error: err }
  } else {
    const errorLabel = 'inputValidationError'
    req.requestContext = {
      cacheKey: errorLabel,
      data: undefined,
      endpointName: errorLabel,
      requestEndpointName: errorLabel,
      transportName: errorLabel,
      meta: { error: err },
    }
  }

  // Add the request context to the error so that we can check things like incoming params, endpoint, etc
  const errorWithContext = {
    ...req.requestContext,
    error: {
      name: err.name,
      stack: err.stack,
      message: err.message,
    },
    reqBody: req.body,
  }

  if (err instanceof AdapterTimeoutError) {
    // AdapterTimeoutError are somewhat expected when the adapter doesn't find a response in the cache within the specified polling interval
    // This is common on startup so logging these errors as debug to help alleviate logs getting flooded in the beginning
    censorLogs(() => errorCatcherLogger.debug(errorWithContext))
    res.status(err.statusCode).send(err.toJSONResponse())
  } else if (err instanceof AdapterError) {
    // We want to log these as warn, because although they are to be expected, NOPs should
    // Only use "correct" job specs and therefore not hit adapters with invalid requests.
    censorLogs(() => errorCatcherLogger.warn(errorWithContext))
    res.status(err.statusCode).send(err.toJSONResponse())
  } else if (err instanceof RedisError) {
    // Native ioredis error
    censorLogs(() => errorCatcherLogger.warn(errorWithContext))
    const replyError = err as typeof RedisError
    if (process.env['METRICS_ENABLED']) {
      recordRedisCommandMetric(CMD_SENT_STATUS.FAIL, replyError.command?.name)
    }
    res.status(500).send(replyError.message || 'There was an unexpected error with the Redis cache')
  } else if (err.name === 'FastifyError') {
    censorLogs(() => errorCatcherLogger.error(errorWithContext))
    res.status((err as FastifyError).statusCode as number).send(err.message)
  } else {
    censorLogs(() => errorCatcherLogger.error(errorWithContext))
    res.status(500).send(err.message || 'There was an unexpected error in the adapter.')
  }
}
