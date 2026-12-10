import { SimpleResponseCache } from '../cache/response'
import { AdapterSettings } from '../config'
import { TransportRoutes } from '../transports'
import { CompositeTransport } from '../transports/composite'
import {
  AdapterRequest,
  AdapterRequestData,
  Overrides,
  TimestampedProviderResult,
  makeLogger,
  getCanonicalAdapterName,
  canonicalizeAdapterNameKeys,
} from '../util'
import { BID_ASK_PARAM, INVERSION_PARAM, InversionTransform } from './inverse'
import { InputParameters } from '../validation'
import { AdapterError } from '../validation/error'
import { TypeFromDefinition } from '../validation/input-params'
import {
  AdapterDependencies,
  AdapterEndpointInterface,
  AdapterEndpointParams,
  CustomInputValidator,
  CustomOutputValidator,
  EndpointGenerics,
  EndpointRateLimitingConfig,
  QuoteFieldsMode,
  RequestTransform,
} from './types'

const logger = makeLogger('AdapterEndpoint')
export const DEFAULT_TRANSPORT_NAME = 'default_single_transport'

/**
 * Main class to represent an endpoint within an External Adapter
 */
export class AdapterEndpoint<T extends EndpointGenerics> implements AdapterEndpointInterface<T> {
  name: string
  adapterName!: string
  aliases?: string[] | undefined
  transportRoutes: TransportRoutes<T>
  inputParameters: InputParameters<T['Parameters']>
  rateLimiting?: EndpointRateLimitingConfig | undefined
  cacheKeyGenerator?: (data: TypeFromDefinition<T['Parameters']>) => string
  customInputValidation?: CustomInputValidator<T>
  customOutputValidation?: CustomOutputValidator | undefined
  inversionTransform?: InversionTransform<T>
  bidAskInversionTransform?: InversionTransform<T>
  supportsBidAsk?: boolean
  quoteFieldsMode: QuoteFieldsMode

  /**
   * Optional validator that runs for requests that opted into bid/ask before inversion.
   * Kept separate from resultValidator so legacy result-only behavior is unchanged.
   */
  protected bidAskResultValidator?: (
    result: TimestampedProviderResult<T>,
  ) => TimestampedProviderResult<T>

  /**
   * Optional validator that can be overridden by endpoint subclasses to validate or transform
   * a provider result before it is written to the response cache and published to gRPC subscribers.
   * Runs after the transport has built the result and attached timestamps, but before the cache write.
   */
  protected resultValidator?(result: TimestampedProviderResult<T>): TimestampedProviderResult<T>

  requestTransforms: RequestTransform<T>[]
  overrides?: Record<string, string> | undefined
  customRouter?: (
    req: AdapterRequest<TypeFromDefinition<T['Parameters']>>,
    settings: T['Settings'],
  ) => string
  defaultTransport?: string
  enableCompositeTransport?: boolean

  constructor(params: AdapterEndpointParams<T>) {
    this.name = params.name
    this.aliases = params.aliases
    // These ifs are annoying but it's to make it type safe
    if ('transportRoutes' in params) {
      this.transportRoutes = params.transportRoutes
      this.customRouter = params.customRouter
      this.defaultTransport = params.defaultTransport
      this.enableCompositeTransport = params.enableCompositeTransport
      if (params.enableCompositeTransport && this.transportRoutes.routeNames().length < 2) {
        throw new AdapterError({
          statusCode: 400,
          message: `Composite transport requires at least 2 transports`,
        })
      }
    } else {
      this.transportRoutes = new TransportRoutes<T>().register(
        DEFAULT_TRANSPORT_NAME,
        params.transport,
      )
    }

    this.inputParameters = params.inputParameters || new InputParameters({})
    this.rateLimiting = params.rateLimiting
    this.cacheKeyGenerator = params.cacheKeyGenerator
    this.customInputValidation = params.customInputValidation
    this.customOutputValidation = params.customOutputValidation
    this.overrides = params.overrides
    this.bidAskInversionTransform = params.bidAskInversionTransform
    this.supportsBidAsk = params.supportsBidAsk
    this.quoteFieldsMode = params.quoteFieldsMode ?? 'preserve'
    this.requestTransforms = [this.symbolOverrider.bind(this), ...(params.requestTransforms || [])]
  }

  /**
   * Performs all necessary initialization processes that are async or need async initialized dependencies
   *
   * @param dependencies - all dependencies initialized at the adapter level
   * @param adapterSettings - configuration for the adapter
   */
  async initialize(
    adapterName: string,
    dependencies: AdapterDependencies,
    adapterSettings: T['Settings'],
  ): Promise<void> {
    const reservedParam = this.inputParameters.params.find((param) =>
      param.aliases.includes(INVERSION_PARAM),
    )
    if (reservedParam) {
      throw new AdapterError({
        statusCode: 500,
        message: `Endpoint "${this.name}" input param "${reservedParam.name}" uses reserved name/alias "${INVERSION_PARAM}". Rename it; inversion is a framework-reserved request param.`,
      })
    }

    const reservedBidAskParam = this.inputParameters.params.find((param) =>
      param.aliases.includes(BID_ASK_PARAM),
    )
    if (reservedBidAskParam) {
      throw new AdapterError({
        statusCode: 500,
        message: `Endpoint "${this.name}" input param "${reservedBidAskParam.name}" uses reserved name/alias "${BID_ASK_PARAM}". Rename it; bid/ask selection is a framework-reserved request param.`,
      })
    }

    this.adapterName = adapterName
    const responseCache = new SimpleResponseCache({
      dependencies,
      adapterSettings: adapterSettings as AdapterSettings,
      adapterName,
      endpointName: this.name,
      inputParameters: this.inputParameters,
    })

    if (this.resultValidator) {
      responseCache.resultValidator = this.resultValidator.bind(this)
    }
    if (this.inversionTransform) {
      responseCache.inversionTransform = this.inversionTransform
    }
    if (this.bidAskInversionTransform) {
      responseCache.bidAskInversionTransform = this.bidAskInversionTransform
    }
    responseCache.quoteFieldsMode = this.quoteFieldsMode
    if (this.bidAskResultValidator) {
      responseCache.bidAskResultValidator = this.bidAskResultValidator.bind(this)
    }

    const transportDependencies = {
      ...dependencies,
      responseCache,
    }

    if (this.enableCompositeTransport && !adapterSettings.COMPOSITE_TRANSPORT) {
      logger.warn(
        `enableCompositeTransport true for endpoint "${this.name}", but COMPOSITE_TRANSPORT is not enabled`,
      )
    }

    if (this.enableCompositeTransport && adapterSettings.COMPOSITE_TRANSPORT) {
      logger.debug(`Enabling composite transport for endpoint "${this.name}"...`)
      this.transportRoutes = new TransportRoutes<T>().register(
        DEFAULT_TRANSPORT_NAME,
        new CompositeTransport(Object.fromEntries(this.transportRoutes.entries())),
      )
    }

    logger.debug(`Initializing transports for endpoint "${this.name}"...`)
    for (const [transportName, transport] of this.transportRoutes.entries()) {
      await transport.initialize(transportDependencies, adapterSettings, this.name, transportName)
    }
  }

  /**
   * Takes the incoming request and applies all request transforms in the adapter
   *
   * @param req - the current adapter request
   * @returns the request after passing through all request transforms
   */
  runRequestTransforms(
    req: AdapterRequest<TypeFromDefinition<T['Parameters']>>,
    settings: T['Settings'],
  ): void {
    for (const transform of this.requestTransforms) {
      transform(req, settings)
    }
  }

  getRequestOverrides(data: Record<string, string>, overrides?: Overrides) {
    const overrideAdapterName = getCanonicalAdapterName(data['adapterNameOverride'])
    const adapterName = getCanonicalAdapterName(this.adapterName)
    const canonicalOverrides: Overrides | undefined = canonicalizeAdapterNameKeys(overrides)
    return canonicalOverrides?.[overrideAdapterName] || canonicalOverrides?.[adapterName]
  }

  /**
   * Default request transform that takes requests and manipulates base params
   *
   * @param adapter - the current adapter
   * @param req - the current adapter request
   * @returns the modified (or new) request
   */
  symbolOverrider(req: AdapterRequest<TypeFromDefinition<T['Parameters']>>) {
    const data = req.requestContext.data as Record<string, string>
    const rawRequestBody = req.body as { data?: { overrides?: Overrides } }
    const requestOverrides = this.getRequestOverrides(data, rawRequestBody.data?.overrides)
    const base = data['base']
    if (requestOverrides?.[base]) {
      // Perform overrides specified in the request payload
      data['base'] = requestOverrides[base]
    } else if (this.overrides?.[base]) {
      // Perform hardcoded adapter overrides
      data['base'] = this.overrides[base]
    }

    return req
  }

  getTransportNameForRequest(
    req: AdapterRequest<TypeFromDefinition<T['Parameters']>>,
    settings: T['Settings'],
  ): string {
    // If there's only one transport, return it
    if (this.transportRoutes.get(DEFAULT_TRANSPORT_NAME)) {
      return DEFAULT_TRANSPORT_NAME
    }

    // Attempt to get the transport to use from:
    //   1. Custom router (whatever logic the user wrote)
    //   2. Default router (try to get it from the input params)
    //   3. Default transport (if it was specified in the instance params)
    const rawTransportName =
      (this.customRouter && this.customRouter(req, settings)) ||
      this.defaultRouter(req) ||
      this.defaultTransport

    if (!rawTransportName) {
      throw new AdapterError({
        statusCode: 400,
        message: `No result was fetched from a custom router, no transport was specified in the input parameters, and this endpoint does not have a default transport set.`,
      })
    }

    const transportName = rawTransportName.toLowerCase()
    if (!this.transportRoutes.get(transportName)) {
      throw new AdapterError({
        statusCode: 400,
        message: `No transport found for key "${transportName}", must be one of ${JSON.stringify(
          this.transportRoutes.routeNames(),
        )}`,
      })
    }

    logger.debug(`Request will be routed to transport "${transportName}"`)
    return transportName
  }

  /**
   * Default routing strategy. Will try and use the transport override if present
   * or transport input parameter in the request body.
   *
   * @param req - The current adapter request
   * @returns the transport param or override if present
   */
  private defaultRouter(req: AdapterRequest<TypeFromDefinition<T['Parameters']>>) {
    // DefaultRouter is called before customInputValidation, so we don't have
    // the validation data on the requestContext yet.
    const data: Record<string, string> = {}
    const rawRequestBody = req.body as unknown as { data: AdapterRequestData }
    const requestOverrides = this.getRequestOverrides(data, rawRequestBody.data?.overrides)
    // Transport override
    if (requestOverrides?.['transport']) {
      return requestOverrides['transport']
    }
    return rawRequestBody.data?.transport
  }
}
