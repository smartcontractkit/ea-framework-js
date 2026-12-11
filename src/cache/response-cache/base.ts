import { AdapterDependencies, type QuoteFieldsMode } from '../../adapter'
import {
  hasBidAskEnabled,
  hasInversionEnabled,
  inversionError,
  InversionTransform,
  stripQuoteFields,
} from '../../adapter/inverse'
import { AdapterSettings } from '../../config'
import {
  AdapterResponse,
  makeLogger,
  ResponseGenerics,
  TimestampedAdapterResponse,
  TimestampedProviderResult,
  censor,
  censorLogs,
  TimestampedProviderErrorResponse,
} from '../../util'
import {
  InputParameters,
  InputParametersDefinition,
  TypeFromDefinition,
} from '../../validation/input-params'
import { Cache, calculateAdapterName, calculateCacheKey, calculateFeedId } from '../'
import CensorList from '../../util/censor/censor-list'
import { validator } from '../../validation/utils'

const logger = makeLogger('ResponseCache')

export abstract class ResponseCache<
  T extends { Parameters: InputParametersDefinition; Response: ResponseGenerics },
> {
  cache: Cache<AdapterResponse<T['Response']>>
  inputParameters: InputParameters<T['Parameters']>
  adapterName: string
  endpointName: string
  adapterSettings: AdapterSettings
  dependencies: AdapterDependencies
  resultValidator?: (result: TimestampedProviderResult<T>) => TimestampedProviderResult<T>
  bidAskResultValidator?: (result: TimestampedProviderResult<T>) => TimestampedProviderResult<T>
  inversionTransform?: InversionTransform<T>
  bidAskInversionTransform?: InversionTransform<T>
  quoteFieldsMode: QuoteFieldsMode = 'preserve'

  constructor({
    inputParameters,
    adapterName,
    endpointName,
    adapterSettings,
    dependencies,
  }: {
    dependencies: AdapterDependencies
    adapterSettings: AdapterSettings
    adapterName: string
    endpointName: string
    inputParameters: InputParameters<T['Parameters']>
  }) {
    this.dependencies = dependencies
    this.cache = dependencies.cache as Cache<AdapterResponse<T['Response']>>
    this.inputParameters = inputParameters
    this.adapterName = adapterName
    this.endpointName = endpointName
    this.adapterSettings = adapterSettings
  }

  /**
   * Sets responses in the adapter cache (adding necessary metadata and defaults).
   * Applies the endpoint's optional resultValidator before delegating to the subclass-specific
   * cache write implementation.
   *
   * @param transportName - transport name
   * @param results - the entries to write to the cache
   */
  async write(transportName: string, results: TimestampedProviderResult<T>[]): Promise<void> {
    // Opt-in endpoints keep legacy variants result-only even when a bid/ask variant is active
    // for the same provider pair.
    let prepared = results
    if (this.quoteFieldsMode === 'opt-in') {
      prepared = prepared.map((result) => {
        return hasBidAskEnabled(result.params)
          ? result
          : { params: result.params, response: stripQuoteFields(result.response) }
      })
    }

    if (this.bidAskResultValidator) {
      const bidAskValidator = this.bidAskResultValidator
      prepared = prepared.map((result) => {
        if (!hasBidAskEnabled(result.params) || result.response.errorMessage) {
          return result
        }
        try {
          return bidAskValidator(result)
        } catch (error) {
          const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
          const safeDetail = censor(detail, CensorList.getAll()) ?? detail
          censorLogs(() => logger.warn(`Bid/ask result validator threw: ${safeDetail}`))
          return inversionError(
            result.params,
            result.response.timestamps,
            `Bid/ask validation failed: ${safeDetail}`,
          )
        }
      })
    }

    const hasInversion = prepared.some((result) => hasInversionEnabled(result.params))
    if (!hasInversion) {
      return this._write(transportName, this.validateResults(prepared))
    }

    const transformed = prepared.map((result) => {
      if (!hasInversionEnabled(result.params) || result.response.errorMessage) {
        return result
      }

      const wantsBidAsk = hasBidAskEnabled(result.params)
      const transform = wantsBidAsk ? this.bidAskInversionTransform : this.inversionTransform
      if (!transform) {
        return inversionError(
          result.params,
          result.response.timestamps,
          wantsBidAsk
            ? `Inversion failed: endpoint "${this.endpointName}" transport "${transportName}" has no bid/ask inversion transform`
            : `Inversion failed: endpoint "${this.endpointName}" transport "${transportName}" has no inversion transform`,
        )
      }
      try {
        return transform(result)
      } catch (error) {
        const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
        const safeDetail = censor(detail, CensorList.getAll()) ?? detail
        censorLogs(() => logger.warn(`Inversion transform threw: ${safeDetail}`))
        return inversionError(
          result.params,
          result.response.timestamps,
          `Inversion failed: transform threw: ${safeDetail}`,
        )
      }
    })

    return this._write(transportName, this.validateResults(transformed))
  }

  private validateResults(results: TimestampedProviderResult<T>[]): TimestampedProviderResult<T>[] {
    const resultValidator = this.resultValidator
    if (!resultValidator) {
      return results
    }

    return results.map((result) => {
      if (result.response.errorMessage) {
        return result
      }

      let params = result.params
      try {
        if (!hasInversionEnabled(result.params)) {
          return resultValidator(result)
        }

        // Keep cache identity stable if the validator mutates params.
        params = structuredClone(result.params)
        const validated = resultValidator({ ...result, params: structuredClone(params) })
        return { params, response: validated.response }
      } catch (error) {
        const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
        const safeDetail = censor(detail, CensorList.getAll()) ?? detail
        censorLogs(() => logger.warn(`Result validator threw: ${safeDetail}`))
        return inversionError(
          params,
          result.response.timestamps,
          `Result validation failed: ${safeDetail}`,
        )
      }
    })
  }

  /**
   * Subclass-specific implementation of the cache write. Subclasses must implement this instead of
   * overriding write() so that resultValidator is always applied consistently.
   *
   * @param transportName - transport name
   * @param results - the entries to write to the cache
   */
  protected abstract _write(
    transportName: string,
    results: TimestampedProviderResult<T>[],
  ): Promise<void>

  /**
   * Sets responses with metadata in the adapter cache
   *
   * @param entries - the entries to write to the cache
   */
  abstract writeEntries(
    entries: {
      key: string
      value: AdapterResponse<T['Response']>
    }[],
  ): Promise<void>

  /**
   * Sets a new TTL value for already cached responses in the adapter cache
   *
   * @param transportName - transport name
   * @param params - set of parameters that uniquely relate to the response
   * @param ttl - a new time in milliseconds until the response expires
   */
  async writeTTL(
    transportName: string,
    params: TypeFromDefinition<T['Parameters']>[],
    ttl: number,
  ): Promise<void> {
    for (const param of params) {
      const key = this.getCacheKey(transportName, param)
      this.cache.setTTL(key, ttl)
    }
  }

  async get(key: string) {
    return this.cache.get(key)
  }

  protected generateCacheEntry(
    transportNameForMeta: string,
    transportNameForCache: string,
    r: TimestampedProviderResult<T>,
  ) {
    const censorList = CensorList.getAll()
    const { data, result, errorMessage } = r.response
    if (!errorMessage && data === undefined) {
      logger.warn('The "data" property of the response is undefined.')
    } else if (!errorMessage && result === undefined) {
      logger.warn('The "result" property of the response is undefined.')
    }
    let censoredResponse
    if (!censorList.length) {
      censoredResponse = r.response
    } else {
      try {
        censoredResponse = censor(r.response, censorList, true) as TimestampedAdapterResponse<
          T['Response']
        >
      } catch (error) {
        censorLogs(() => logger.error(`Error censoring response: ${error}`))
        censoredResponse = {
          statusCode: 502,
          errorMessage: 'Response could not be censored due to an error',
          timestamps: r.response.timestamps,
        }
      }
    }

    const response: AdapterResponse<T['Response']> = {
      ...censoredResponse,
      statusCode: (censoredResponse as TimestampedProviderErrorResponse).statusCode || 200,
    }

    if (this.adapterSettings.METRICS_ENABLED && this.adapterSettings.EXPERIMENTAL_METRICS_ENABLED) {
      response.meta = {
        adapterName: calculateAdapterName(this.adapterName, r.params),
        transportName: transportNameForMeta,
        metrics: {
          feedId: calculateFeedId(
            {
              adapterSettings: this.adapterSettings,
            },
            r.params,
          ),
        },
      }
    }

    if (response.timestamps?.providerIndicatedTimeUnixMs !== undefined) {
      const timestampValidator = validator.responseTimestamp()
      const error = timestampValidator.fn(response.timestamps?.providerIndicatedTimeUnixMs)
      if (error) {
        censorLogs(() => logger.warn(`Provider indicated time is invalid: ${error}`))
      }
    }

    return {
      key: this.getCacheKey(transportNameForCache, r.params),
      value: response,
    } as const
  }

  getCacheKey(transportName: string, params: TypeFromDefinition<T['Parameters']>) {
    return calculateCacheKey({
      transportName,
      data: params,
      adapterName: this.adapterName,
      endpointName: this.endpointName,
      adapterSettings: this.adapterSettings,
    })
  }
}
