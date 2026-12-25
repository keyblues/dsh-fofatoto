/** Shared JSON Schema helpers for tool outputs. */

export function scalarOrNullSchema(description) {
  return {
    description,
    oneOf: [{ type: 'number' }, { type: 'string' }, { type: 'boolean' }, { type: 'null' }],
  };
}

export const COST_RECEIPT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    requests: { type: 'integer' },
    recordsFetched: { type: 'integer' },
    recordsReturned: { type: 'integer' },
    reportedConsumedFpoint: scalarOrNullSchema('服务端回报的消耗 F 点（未报告时为 null，按 0 F 点计）'),
    reportedRequiredFpoints: scalarOrNullSchema('服务端回报的应付 F 点（未报告时为 null）'),
    chargeSource: { type: 'string', enum: ['api_response', 'not_reported'] },
    fpointTripped: { type: 'boolean' },
  },
  required: ['requests', 'recordsFetched', 'recordsReturned', 'reportedConsumedFpoint', 'reportedRequiredFpoints', 'chargeSource', 'fpointTripped'],
};

export const PROFILE_SUMMARY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    multiProfile: { type: 'boolean' },
  },
  required: ['id', 'name', 'multiProfile'],
};

export function makeProfileSummary(profile, profileCount = 1) {
  const id = String(profile?.id || 'default');
  const name = String(profile?.name || id);
  return {
    id,
    name,
    multiProfile: Number(profileCount) > 1,
  };
}

export function tagProfileError(error, profile, profileCount = 1) {
  const msg = error instanceof Error ? error.message : String(error);
  if (Number(profileCount) <= 1) return error instanceof Error ? error : new Error(msg);
  const label = String(profile?.name || profile?.id || '').trim();
  if (!label || msg.startsWith(`[${label}]`)) return error instanceof Error ? error : new Error(msg);
  return new Error(`[${label}] ${msg}`);
}
