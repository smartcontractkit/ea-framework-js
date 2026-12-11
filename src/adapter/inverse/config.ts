import { AdapterInputError } from '../../validation/error'

/** Reserved request parameter that enables inversion. */
export const INVERSION_PARAM = 'inversion'

/**
 * Reserved request parameter that asks the adapter to expose bid/ask/mid quote fields.
 * This is intentionally separate from inversion: inversion alone keeps single-value behavior,
 * while `bidAsk: true` opts the feed into quote fields and quote-aware inversion.
 */
export const BID_ASK_PARAM = 'bidAsk'

/** Config accepted from the request/jobspec. */
export type InversionRequestConfig = {
  enabled: boolean
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const validateInversionRequestConfig = (config: unknown): InversionRequestConfig => {
  // `inversion: false` is a no-op, matching `bidAsk: false`. The object form remains
  // `{ enabled: boolean }`; anything else is rejected.
  if (config === false) {
    return { enabled: false }
  }

  if (!isRecord(config)) {
    throw new AdapterInputError({
      statusCode: 400,
      message: `[Param: ${INVERSION_PARAM}] must be an object`,
    })
  }

  const unknownKeys = Object.keys(config).filter((key) => key !== 'enabled')
  if (unknownKeys.length) {
    throw new AdapterInputError({
      statusCode: 400,
      message: `[Param: ${INVERSION_PARAM}] contains unsupported keys: ${unknownKeys.join(', ')}`,
    })
  }

  if (typeof config['enabled'] !== 'boolean') {
    throw new AdapterInputError({
      statusCode: 400,
      message: `[Param: ${INVERSION_PARAM}.enabled] must be a boolean`,
    })
  }

  return { enabled: config['enabled'] as boolean }
}

/** Validate the request-level bid/ask flag. */
export const validateBidAskRequestConfig = (value: unknown): boolean => {
  if (typeof value !== 'boolean') {
    throw new AdapterInputError({
      statusCode: 400,
      message: `[Param: ${BID_ASK_PARAM}] must be a boolean`,
    })
  }
  return value
}

/** Read the bid/ask flag from params without throwing on domain-param collisions. */
export const getBidAskConfig = (params: unknown): boolean | undefined => {
  if (!isRecord(params) || !Object.prototype.hasOwnProperty.call(params, BID_ASK_PARAM)) {
    return undefined
  }
  const value = params[BID_ASK_PARAM]
  return typeof value === 'boolean' ? value : undefined
}

/** Whether params explicitly ask for bid/ask quote fields. */
export const hasBidAskEnabled = (params: unknown): boolean => getBidAskConfig(params) === true

/**
 * Read inversion config from params. Checks the property first so Proxy-based
 * test doubles that throw on unknown access stay safe.
 */
export const getInversionConfig = (params: unknown): InversionRequestConfig | undefined => {
  if (!isRecord(params) || !Object.prototype.hasOwnProperty.call(params, INVERSION_PARAM)) {
    return undefined
  }
  const config = params[INVERSION_PARAM]
  return isRecord(config) && typeof config['enabled'] === 'boolean'
    ? { enabled: config['enabled'] }
    : undefined
}

/** Whether params explicitly enable inversion. */
export const hasInversionEnabled = (params: unknown): boolean =>
  getInversionConfig(params)?.enabled === true

/** Remove request-only variant params before provider calls and grouping. */
export const toProviderParams = <T extends Record<string, unknown>>(params: T): T => {
  const hasInversion = Object.prototype.hasOwnProperty.call(params, INVERSION_PARAM)
  const hasBidAsk = Object.prototype.hasOwnProperty.call(params, BID_ASK_PARAM)
  if (!hasInversion && !hasBidAsk) {
    return params
  }
  const copy = { ...params }
  delete copy[INVERSION_PARAM]
  delete copy[BID_ASK_PARAM]
  return copy
}
