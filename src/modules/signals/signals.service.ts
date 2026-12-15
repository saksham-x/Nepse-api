import { addDays, kathmanduDate } from '../../common/utils/time.js';
import { NEPSE_SOURCE } from '../ingestion/providers/nepse.provider.js';
import { requireInstrument } from '../instruments/instruments.service.js';
import { ensureHistory, getFullSeries } from '../market-data/market-data.service.js';
import { evaluateSignals } from './signals.engine.js';

export const SIGNAL_DISCLAIMER = 'Based on technical rules only. Not financial advice.';

export async function getSignals(symbol: string) {
  const instrument = await requireInstrument(symbol);
  const history = await ensureHistory(instrument);
  const today = kathmanduDate();
  const all = await getFullSeries(instrument, '1d', addDays(today, 1));
  // Today's candle changes until the session is final, so signals use closed sessions only.
  const closed = all.filter((c) => !c.provisional);
  const data = evaluateSignals(closed, { today });

  return {
    data,
    meta: {
      symbol: instrument.symbol,
      interval: '1d' as const,
      source: NEPSE_SOURCE,
      adjusted: false,
      basis: 'closed-sessions' as const,
      excludedProvisional: all.length - closed.length,
      historyBars: closed.length,
      history,
      disclaimer: SIGNAL_DISCLAIMER,
    },
  };
}
