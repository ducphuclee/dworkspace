import type { DashboardWidget } from '../../types';

// Plain text on purpose: the author's line breaks are kept, nothing else is
// interpreted. No HTML and no markdown.
export default function TextWidget({ widget }: { widget: DashboardWidget }) {
  return <div className="dash-text">{widget.text ?? ''}</div>;
}
