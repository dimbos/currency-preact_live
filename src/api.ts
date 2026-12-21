export type Currency = 'USD' | 'EUR' | 'CNY';

export const CURRENCIES: Currency[] = ['USD', 'EUR', 'CNY'];

export const CURRENCY_META: Record<Currency, { symbol: string; name: string }> = {
  USD: { symbol: '$', name: 'Доллар США' },
  EUR: { symbol: '€', name: 'Евро' },
  CNY: { symbol: '¥', name: 'Китайский юань' },
};

/** Курсы: сколько рублей стоит 1 единица валюты */
export type RubRates = Record<Currency, number>;

export interface RatesResponse {
  /** Дата курса в формате YYYY-MM-DD */
  date: string;
  rates: RubRates;
}

// Основной источник — живое API ЦБ:
// - в dev-режиме — через прокси Vite (/cbr → cbr-xml-daily.ru), чтобы избежать
//   блокировок антивируса/CORS на локальной машине;
// - в продакшне — напрямую из браузера к cbr-xml-daily.ru.
// Запасной источник — статический rates.json со своего домена (см. getRatesBundle).
const API_BASE = import.meta.env.DEV ? '/cbr' : 'https://www.cbr-xml-daily.ru';

interface CbrResponse {
  Date: string;
  Valute: Record<string, { Value: number; Nominal: number }>;
}

class CbrNetworkError extends Error {}

function toRates(data: CbrResponse): RubRates {
  const rates = {} as RubRates;
  for (const c of CURRENCIES) {
    const v = data.Valute[c];
    if (!v) throw new Error(`В ответе ЦБ нет валюты ${c}`);
    rates[c] = v.Value / v.Nominal;
  }
  return rates;
}

function fmtDate(d: Date): string {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

async function fetchCbr(url: string): Promise<CbrResponse | null> {
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  } catch {
    throw new CbrNetworkError(
      'Нет соединения с API ЦБ (cbr-xml-daily.ru). Проверьте интернет или блокировку антивирусом/провайдером.',
    );
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Ошибка загрузки курсов: HTTP ${res.status}`);
  return (await res.json()) as CbrResponse;
}

export async function getTodayRates(): Promise<RatesResponse> {
  const data = await fetchCbr(`${API_BASE}/daily_json.js`);
  if (!data) throw new Error('Курс ЦБ на сегодня недоступен');
  return { date: data.Date.slice(0, 10), rates: toRates(data) };
}

export interface HistoryEntry {
  /** Запрошенная дата (тот же день N лет назад), YYYY-MM-DD */
  requestedDate: string;
  /** Фактическая дата курса (ближайший предыдущий день с данными) */
  date: string;
  rates: RubRates;
}

export async function getHistoryRates(years = 5): Promise<HistoryEntry[]> {
  const now = new Date();
  const tasks: Promise<HistoryEntry>[] = [];
  for (let i = 1; i <= years; i++) {
    tasks.push(fetchHistoryFor(new Date(now.getFullYear() - i, now.getMonth(), now.getDate())));
  }
  return Promise.all(tasks);
}

async function fetchHistoryFor(target: Date): Promise<HistoryEntry> {
  const requestedDate = fmtDate(target);
  const d = new Date(target);
  // В выходные и праздники архива нет - шагаем назад до ближайшего дня с данными
  for (let attempt = 0; attempt < 14; attempt++) {
    const day = fmtDate(d);
    const [yyyy, mm, dd] = day.split('-');
    let data: CbrResponse | null = null;
    try {
      data = await fetchCbr(`${API_BASE}/archive/${yyyy}/${mm}/${dd}/daily_json.js`);
    } catch (e) {
      // У ответов 404 API не отдаёт CORS-заголовки, поэтому в браузере
      // отсутствие архива за выходной/праздник выглядит как сетевая ошибка.
      // Отличить её от реального обрыва связи нельзя — считаем день пустым.
      if (!(e instanceof CbrNetworkError)) throw e;
    }
    if (data) {
      return { requestedDate, date: data.Date.slice(0, 10), rates: toRates(data) };
    }
    d.setDate(d.getDate() - 1);
  }
  throw new Error(`Нет данных ЦБ около даты ${requestedDate}`);
}

export interface StaticRates {
  generatedAt: string;
  today: RatesResponse;
  history: HistoryEntry[];
}

export interface RatesBundle {
  today: RatesResponse;
  history: HistoryEntry[];
}

async function getStaticRates(): Promise<RatesBundle> {
  const res = await fetch(`${import.meta.env.BASE_URL}rates.json`);
  if (!res.ok) throw new Error(`Нет rates.json: HTTP ${res.status}`);
  const data = (await res.json()) as StaticRates;
  return { today: data.today, history: data.history };
}

/** Приоритет — живое API ЦБ: свежие курсы при каждом открытии страницы.
 * Если API недоступен (блокировка сетью/провайдером), используется rates.json
 * со своего домена — снимок, обновляемый GitHub Actions раз в день.
 * Ошибка показывается, только когда недоступны оба источника. */
export async function getRatesBundle(): Promise<RatesBundle> {
  try {
    const [today, history] = await Promise.all([getTodayRates(), getHistoryRates(5)]);
    return { today, history };
  } catch (liveError) {
    try {
      return await getStaticRates();
    } catch {
      throw liveError;
    }
  }
}

export function formatRub(value: number): string {  return value.toLocaleString('ru-RU', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}
