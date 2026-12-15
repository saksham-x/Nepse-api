import { addDays, kathmanduDate } from '../../common/utils/time.js';
import { NEPSE_SOURCE } from '../ingestion/providers/nepse.provider.js';
import { requireInstrument } from '../instruments/instruments.service.js';
import { ensureHistory, getFullSeries } from '../market-data/market-data.service.js';
import { ensureCorporateActions, loadPriceActions } from '../corporate-actions/corporate-actions.service.js';
import { evaluateSignals } from './signals.engine.js';

export const SIGNAL_DISCLAIMER = 'Based on technical rules only. Not financial advice.';

export async function getSignals(symbol: string) {
  const instrument = await requireInstrument(symbol);
  const [history] = await Promise.all([ensureHistory(instrument), ensureCorporateActions(instrument)]);
  const today = kathmanduDate();
  const all = await getFullSeries(instrument, '1d', addDays(today, 1));
  // Today's candle changes until the session is final, so signals use closed sessions only.
  const closed = all.filter((c) => !c.provisional);
  const actions = (await loadPriceActions([instrument.id])).get(instrument.id) ?? [];
  const data = evaluateSignals(closed, { today, actions });

  return {
    data,
    meta: {
      symbol: instrument.symbol,
      interval: '1d' as const,
      source: NEPSE_SOURCE,
      /** Prices used for the signal are back-adjusted for the bonus/right issues in data.adjustments. */
      adjusted: data.adjustments.length > 0,
      basis: 'closed-sessions' as const,
      excludedProvisional: all.length - closed.length,
      historyBars: closed.length,
      history,
      disclaimer: SIGNAL_DISCLAIMER,
    },
  };
}
