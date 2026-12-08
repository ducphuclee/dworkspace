// Plain-language description of a widget's filters, for the metric caption:
// "Status is not Done · Owner is Ada Lovelace". Pure, no DOM, so the check
// script can bundle it under Node.
import type { Filter, PropDef } from '../types';
import { t } from '../i18n';

/** One filter as a sentence fragment. Returns '' when there is nothing to say
 *  (an operator that needs a value, given none). */
function describeOne(f: Filter, schema?: PropDef[], people?: Map<string, string>): string {
  const prop = schema?.find((p) => p.id === f.property);
  const name = prop?.name || f.property;
  const options = prop?.options ?? [];

  // A filter written before `op` existed: an empty value meant "is not empty".
  const hasValues = (f.values?.length ?? 0) > 0;
  const op = f.op ?? (f.value === '' && !hasValues ? 'is_not_empty' : 'is');

  const valueText = (v: string): string => {
    if (prop?.type === 'person') return people?.get(v) ?? v;
    if (prop?.type === 'select' || prop?.type === 'multiselect') return options.find((o) => o.id === v)?.name ?? v;
    if (prop?.type === 'checkbox') return v === 'true' ? t('Yes') : t('No');
    return v;
  };

  switch (op) {
    case 'is_empty':
      return `${name} ${t('is empty')}`;
    case 'is_not_empty':
      return `${name} ${t('is not empty')}`;
    case 'between': {
      if (!f.value && !f.value2) return '';
      const range = t('between {a} and {b}', { a: f.value, b: f.value2 ?? '' });
      return `${name} ${t('is')} ${range}`;
    }
    default: {
      const list = f.values?.length ? f.values : f.value ? [f.value] : [];
      if (list.length === 0) return '';
      const shown = list.map(valueText).join(` ${t('or')} `);
      const verb =
        op === 'is_not' ? t('is not') : op === 'contains' ? t('contains') : op === 'gt' ? t('greater than') : op === 'lt' ? t('less than') : t('is');
      return `${name} ${verb} ${shown}`;
    }
  }
}

/** The filters of a widget as one line, conditions joined with " · ". Empty
 *  or no filters give ''. */
export function describeFilters(
  filters: Filter[] | undefined,
  schema: PropDef[] | undefined,
  people?: Map<string, string>,
): string {
  if (!filters || filters.length === 0) return '';
  return filters
    .map((f) => describeOne(f, schema, people))
    .filter((s) => s !== '')
    .join(' · ');
}
