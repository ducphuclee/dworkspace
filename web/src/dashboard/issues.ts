import { t } from '../i18n';

// The server names a dashboard problem with a stable code and sends English
// beside it (see validateWidget and validateDashboard in server/dashboard_model.go).
// This turns the code into the reader's own sentence. A code this list does not
// know falls back to the server's English, the same bargain as serverErrors.ts.

function aggregateName(op: string): string {
  switch (op) {
    case 'sum':
      return t('Sum');
    case 'avg':
      return t('Average');
    case 'min':
      return t('Minimum');
    case 'max':
      return t('Maximum');
    default:
      return op;
  }
}

export function dashboardIssueText(
  code: string | undefined,
  params: Record<string, unknown> | undefined,
  fallback: string,
): string {
  const max = String(params?.max ?? '');
  switch (code) {
    // ---- widget shape ----
    case 'widget_id_invalid':
      return t('This widget has no usable ID. Remove it and add it again.');
    case 'widget_type_unknown':
      return t('This widget type does not exist.');
    case 'widget_title_too_long':
      return t('The widget title is limited to {max} characters.', { max });
    case 'widget_text_too_long':
      return t('The widget text is limited to {max} characters.', { max });
    case 'widget_size_invalid':
      return t('The width and height must be between 1 and {max}.', { max });
    case 'widget_needs_source':
      return t('Choose a collection for this widget.');
    case 'widget_ids_duplicate':
      return t('Two widgets share the same ID.');
    case 'too_many_widgets':
      return t('A dashboard can hold at most {max} widgets.', { max });
    case 'position_incomplete':
      return t('Set both the column and the row for this widget, or neither.');
    case 'position_out_of_bounds':
      // One code for both axes: the column's largest value is 11 at most, the row's is 1000.
      return Number(params?.max) > 12
        ? t('The row must be between 0 and {max}.', { max })
        : t('The column must be between 0 and {max} for this width.', { max });

    // ---- query shape ----
    case 'aggregate_unknown':
      return t('This aggregate does not exist.');
    case 'aggregate_needs_property':
      return t('Choose a property to add up, average, or compare.');
    case 'property_id_invalid':
      return t('One of the properties in this widget is not valid.');
    case 'chart_needs_group_by':
      return t('Choose a property to group the chart by.');
    case 'group_by_charts_only':
      return t('Only charts can group by a property.');
    case 'bucket_unknown':
      return t('This date grouping does not exist.');
    case 'sort_invalid':
      return t('This sort order is not valid.');
    case 'too_many_filters':
      return t('A widget can have at most {max} filters.', { max });
    case 'too_many_filter_groups':
      return t('A widget can have at most {max} filter groups.', { max });
    case 'too_many_group_conditions':
      return t('A filter group can have at most {max} conditions.', { max });
    case 'too_many_columns':
      return t('A table can show at most {max} columns.', { max });

    // ---- dashboard shape ----
    case 'config_not_object':
      return t('The {field} setting must be an object.', { field: String(params?.field ?? '') });

    // ---- checked against the collection's schema when the widget runs ----
    case 'aggregate_needs_number':
      return t('{aggregate} needs a number property.', {
        aggregate: aggregateName(String(params?.aggregate ?? '')),
      });
    case 'computed_not_aggregatable':
      return t('This property is calculated or linked, so it cannot be added up here.');
    case 'group_by_type':
      return t('This property cannot be used to group the results.');
    case 'bucket_needs_date':
      return t('Only a date property can be grouped by day, month, or year.');
    case 'group_by_unknown':
      return t('The property to group by no longer exists in the collection.');
    case 'property_unknown':
      return t('A property used in this widget no longer exists in the collection.');

    default:
      return fallback;
  }
}
