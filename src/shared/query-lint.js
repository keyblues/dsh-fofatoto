/**
 * Local FOFA query syntax validation (zero network / zero quota).
 * Catches empty queries, control characters, unbalanced quotes/parens,
 * dangling boolean connectors, and mixed ungrouped && / || operators.
 */

/** Validate a single FOFA query expression locally. */
export function validateQuery(rawQuery) {
  const query = typeof rawQuery === 'string' ? rawQuery.trim() : '';
  const errors = [];
  const warnings = [];

  if (query === '') {
    errors.push('请填写 FOFA 查询语句（query）。');
    return { ok: false, errors, warnings, normalized: '' };
  }
  if (/[\r\n\u0000]/u.test(query)) {
    errors.push('查询语句不能包含换行符或控制字符。');
  }

  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let parenDepth = 0;
  let topLevelAnd = false;
  let topLevelOr = false;

  for (let i = 0; i < query.length; i += 1) {
    const ch = query[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if ((inDouble || inSingle) && ch === '\\') {
      escaped = true;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (inSingle || inDouble) continue;

    if (ch === '(') {
      parenDepth += 1;
    } else if (ch === ')') {
      parenDepth -= 1;
      if (parenDepth < 0) {
        errors.push(`第 ${i + 1} 个字符存在多余的右括号 ")"。`);
        break;
      }
    } else if (parenDepth === 0) {
      if (query.slice(i, i + 2) === '&&') {
        topLevelAnd = true;
        i += 1;
      } else if (query.slice(i, i + 2) === '||') {
        topLevelOr = true;
        i += 1;
      }
    }
  }

  if (inDouble || inSingle) {
    errors.push('查询语句中的引号未闭合。');
  }
  if (parenDepth > 0) {
    errors.push('查询语句中的左括号 "(" 未闭合。');
  }
  if (/^(?:&&|\|\|)|(?:&&|\|\|)$/u.test(query)) {
    errors.push('查询语句开头或结尾不能出现悬空的逻辑运算符（&& / ||）。');
  }
  if (topLevelAnd && topLevelOr) {
    warnings.push('同一层级混用了 && 与 ||，建议用括号明确运算优先级。');
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    normalized: query,
  };
}

/** Expand a batch query template with `{}` placeholder or treat each line as an expression. */
export function expandBatchQueries({ query, queries, template }) {
  const placeholder = '{}';
  const items = Array.isArray(queries) ? queries : [];
  const cleanTargets = items
    .map((line) => (typeof line === 'string' ? line.trim() : ''))
    .filter((line) => line !== '' && !line.startsWith('#'));

  if (cleanTargets.length === 0) {
    const single = typeof query === 'string' ? query.trim() : '';
    return single === '' ? [] : [single];
  }

  const tpl = typeof template === 'string' && template.trim() !== '' ? template.trim() : typeof query === 'string' ? query.trim() : '';
  if (tpl !== '' && tpl.includes(placeholder)) {
    return cleanTargets.map((target) => tpl.replaceAll(placeholder, target));
  }
  if (tpl !== '' && !tpl.includes(placeholder)) {
    // When both a base query (without {}) and targets are supplied, AND each target if query wasn't empty.
    return cleanTargets.map((target) => (target.includes('=') || target.includes('(') ? `(${tpl}) && (${target})` : `${tpl} && ${target}`));
  }
  return cleanTargets;
}
