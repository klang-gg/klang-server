import type { TimestampStyle } from '@klang/shared';
import { Tooltip } from '@klang/ui';
import { memo } from 'react';

import { useFormatter } from '../i18n/format.js';
import { useTimestampText } from '../lib/timestamps.js';

/**
 * A timestamp inside a message (`<t:1735689600:R>`, docs/08, timestamps and
 * subtext): the date in your language and zone, in a quiet pill like a mention's but
 * without colour (it isn't an action nor does it claim anything), with the whole date on
 * hover. A relative one (`R`) changes by itself, and only it repaints: the list doesn't.
 * In one piece: split across two lines, the pill read as two pills. It goes to the next line
 * whole ("in 2 days" fits on a phone).
 */
export const MessageTimestamp = memo(function MessageTimestamp({
  unix,
  style,
}: {
  readonly unix: number;
  readonly style: TimestampStyle;
}) {
  const f = useFormatter();
  const ms = unix * 1000;
  const text = useTimestampText(f, ms, style);
  return (
    <Tooltip label={f.fullTimestamp(ms)} side="top">
      <time
        dateTime={new Date(ms).toISOString()}
        data-timestamp={style}
        className="whitespace-nowrap rounded-[5px] bg-surface-hover px-0.5 tabular-nums"
      >
        {text}
      </time>
    </Tooltip>
  );
});
