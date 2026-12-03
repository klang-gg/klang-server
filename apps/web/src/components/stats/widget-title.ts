/**
 * A widget's title: the one it was given or, if none, its metric's and grouping's
 * ("Messages per day"), in the viewer's language. That way a shared dashboard reads in
 * each person's language even if someone who speaks another one made it.
 */
import type { Widget } from '@klang/shared';
import { useTranslation } from 'react-i18next';

export function useWidgetTitle(widget: Pick<Widget, 'title' | 'metric' | 'groupBy'>): string {
  const { t } = useTranslation('stats');
  if (widget.title) return widget.title;
  return t(`title.${widget.groupBy}`, { metric: t(`metrics.${widget.metric}.name`) });
}
