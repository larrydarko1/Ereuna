/**
 * screener-query — turning stored filters into a MongoDB query, and running it.
 * Owns: query construction and result retrieval, with each page's price and
 * today's change brought up to the latest quote.
 * Does NOT own: filter storage (screener-filters.ts), bounds (screener-bounds.ts)
 * or the quote itself (services/market/market-quotes.ts).
 */
import type { Document, Filter, WithId } from 'mongodb';
import { ObjectId } from 'mongodb';

import {
    DATE_FILTERS,
    ENUM_FILTERS,
    FLAG_FILTERS,
    isList,
    isOneOf,
    isRecord,
    MA_FILTERS,
    numeric,
    RANGE_FILTERS,
    toResultColumns,
    screenerResultPageSchema,
    type AssetInfoDoc,
    type Quote,
    type ScreenerColumn,
    type ScreenerDoc,
    type ScreenerFilterValue,
    type ScreenerResult,
    type ScreenerResultPage,
} from '@ereuna/shared';

import { userKey, withCache } from '@/lib/cache.js';
import { getDb } from '@/lib/db.js';
import { quotes } from '@/services/market/index.js';
import { getScreener } from '@/services/screener/screener-crud.js';

/** One branch of the combined query, tagged with the screener that produced it. */
type TaggedAsset = AssetInfoDoc & { screeners: string[] };

/** A column path that steps through an array index, like `quarterlyFinancials.0.roe`. */
const INDEXED_COLUMN = /^(?<array>[^.]+)\.(?<index>\d+)\.(?<field>.+)$/;

const MA_DIRECTIONS = ['abv', 'blw'] as const;

/** The columns a quote answers more recently than the nightly run does. */
const PRICE_COLUMN = 'TimeSeries.close';
const CHANGE_COLUMN = 'todaychange';

/** The categorical columns, whose cells are text; every other column is a figure. */
const TEXT_COLUMNS: ReadonlySet<string> = new Set(ENUM_FILTERS.map((spec) => spec.queryPath));

/** Columns every result carries, on top of whatever the user has selected. */
const BASE_PROJECTION = {
    _id: 0,
    Symbol: 1,
    Name: 1,
    AssetType: 1,
    Sector: 1,
    Exchange: 1,
} as const;

export async function runScreener(
    userId: string,
    screenerName: string,
    options: { page: number; limit: number; columns?: string[]; hiddenSymbols?: string[] },
): Promise<ScreenerResultPage> {
    const screener = await getScreener(userId, screenerName);
    const { page, limit, columns = [], hiddenSymbols = [] } = options;

    const result = await withCache(
        userKey(userId, 'screener', screener._id.toHexString(), String(page), String(limit)),
        screenerResultPageSchema,
        () => executeQuery(buildQuery(screener.filters, hiddenSymbols), { page, limit, columns }),
        { dataType: 'price' },
    );
    return withLatestPrices(result);
}

/** Run every screener the user has switched on, as one query. */
export async function runIncludedScreeners(
    userId: string,
    options: { page: number; limit: number; columns?: string[]; hiddenSymbols?: string[] },
): Promise<ScreenerResultPage> {
    const userObjectId = new ObjectId(userId);
    const { page, limit, columns = [], hiddenSymbols = [] } = options;

    const screeners = await getDb()
        .collection<ScreenerDoc>('Screeners')
        .find({ userId: userObjectId, include: true })
        .toArray();

    if (screeners.length === 0) return { items: [], total: 0, page, pages: 0 };

    const result = await withCache(
        userKey(userId, 'screener', 'combined', String(page), String(limit)),
        screenerResultPageSchema,
        () => executeCombined(screeners, { page, limit, columns, hiddenSymbols }),
        { dataType: 'price' },
    );
    return withLatestPrices(result);
}

/**
 * The hidden list, as full rows rather than bare symbols.
 * It is the same projection every other result page gets, because the point of
 * the list is deciding whether something still deserves to be hidden — and a
 * column of symbols with nothing beside them cannot answer that.
 */
export async function runHiddenSymbols(
    userId: string,
    options: { page: number; limit: number; columns?: string[]; hiddenSymbols?: string[] },
): Promise<ScreenerResultPage> {
    const { page, limit, columns = [], hiddenSymbols = [] } = options;
    if (hiddenSymbols.length === 0) return { items: [], total: 0, page, pages: 0 };

    const result = await withCache(
        userKey(userId, 'screener', 'hidden', String(page), String(limit)),
        screenerResultPageSchema,
        () => executeQuery({ Delisted: { $ne: true }, Symbol: { $in: hiddenSymbols } }, { page, limit, columns }),
        { dataType: 'price' },
    );
    return withLatestPrices(result);
}

/**
 * A page with its price and today's change taken from the latest quote. The
 * nightly run's are a session old from the next open until it runs again, and
 * today's bar is priced by the quote as it builds. Filters still match on the
 * nightly figures, so during the session a row can sit just outside a price
 * filter it matched at the last close.
 */
async function withLatestPrices(page: ScreenerResultPage): Promise<ScreenerResultPage> {
    const priced = page.items.filter((item) => PRICE_COLUMN in item.columns || CHANGE_COLUMN in item.columns);
    if (priced.length === 0) return page;

    const bySymbol = new Map((await quotes(priced.map((item) => item.symbol))).map((quote) => [quote.symbol, quote]));
    return { ...page, items: page.items.map((item) => withQuote(item, bySymbol.get(item.symbol))) };
}

/** The change goes in the nightly run's unit, a fraction, which the live feed's percentage is divided into too. */
function withQuote(item: ScreenerResult, quote: Quote | undefined): ScreenerResult {
    if (quote === undefined) return item;

    const columns = { ...item.columns };
    if (PRICE_COLUMN in columns) columns[PRICE_COLUMN] = quote.close;
    if (CHANGE_COLUMN in columns) {
        columns[CHANGE_COLUMN] = quote.changePercent === null ? null : quote.changePercent / 100;
    }
    return { ...item, columns };
}

/**
 * The MongoDB query one screener's stored filters describe.
 * Every filter kind lands here: a range becomes `{ $gt, $lt }` on its query
 * path, a categorical one `$in`, and anything comparing two fields — price, and
 * every moving-average relation — an `$expr` collected into `$and`, because
 * assigning each to `query.$expr` in turn silently keeps only the last.
 */
function buildQuery(filters: Record<string, ScreenerFilterValue>, hiddenSymbols: string[] = []): Filter<AssetInfoDoc> {
    // A delisted asset keeps its last figures, so without this it still matches filters
    const query: Filter<AssetInfoDoc> = { Delisted: { $ne: true } };
    const expressions: Document[] = [];

    for (const spec of RANGE_FILTERS) {
        const value = filters[spec.field];
        if (!isRange(value)) continue;
        const [min, max] = value;

        // Price lives inside the embedded time series, so it is compared as an
        // expression rather than as a field range.
        if (spec.bounds.kind === 'latestClose') {
            expressions.push({ $and: [{ $gt: [`$${spec.queryPath}`, min] }, { $lt: [`$${spec.queryPath}`, max] }] });
            continue;
        }

        query[spec.queryPath] = { $gt: min, $lt: max };
    }

    for (const spec of ENUM_FILTERS) {
        const value = filters[spec.field];
        if (Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === 'string')) {
            query[spec.queryPath] = { $in: value };
        }
    }

    for (const spec of DATE_FILTERS) {
        const value = filters[spec.field];
        if (!isDateRange(value)) continue;
        query[spec.queryPath] = { $gte: new Date(value[0]), $lte: new Date(value[1]) };
    }

    for (const spec of MA_FILTERS) {
        const value = filters[spec.field];
        if (typeof value !== 'string') continue;

        const relation = parseMaRelation(value);
        if (relation === null) continue;

        const operator = relation.direction === 'abv' ? '$gt' : '$lt';
        const rhs = relation.target === 'price' ? '$TimeSeries.close' : `$MA${relation.target}`;
        expressions.push({ [operator]: [`$${spec.path}`, rhs] });
    }

    for (const spec of FLAG_FILTERS) {
        if (filters[spec.field] !== true) continue;
        const extreme = spec.field === 'NewHigh' ? '$fiftytwoWeekHigh' : '$fiftytwoWeekLow';
        const operator = spec.field === 'NewHigh' ? '$gte' : '$lte';
        expressions.push({ [operator]: ['$TimeSeries.close', extreme] });
    }

    if (hiddenSymbols.length > 0) query.Symbol = { $nin: hiddenSymbols };
    if (expressions.length > 0) query.$and = expressions.map((expr) => ({ $expr: expr }));

    return query;
}

/**
 * The union of every included screener, annotated with which of them matched.
 * A single `$or` cannot say that: it answers whether a symbol matched at all,
 * and the whole value of the combined list is that a symbol several screens
 * agree on deserves to be looked at first. So each screener runs as its own
 * `$match`, is tagged with its name, and the branches are grouped back together
 * by symbol — which is also what makes a symbol matched twice appear once.
 */
async function executeCombined(
    screeners: WithId<ScreenerDoc>[],
    options: { page: number; limit: number; columns: string[]; hiddenSymbols: string[] },
): Promise<ScreenerResultPage> {
    const { page, limit, hiddenSymbols } = options;
    const columns = toResultColumns(options.columns);
    const projection = buildProjection(columns);

    const branch = (screener: WithId<ScreenerDoc>): Document[] => [
        { $match: buildQuery(screener.filters, hiddenSymbols) },
        { $project: { ...projection, matchedBy: { $literal: screener.name } } },
    ];

    const [first, ...rest] = screeners;
    if (first === undefined) return { items: [], total: 0, page, pages: 0 };

    const [result] = await getDb()
        .collection<AssetInfoDoc>('AssetInfo')
        .aggregate<{ items: TaggedAsset[]; total: { value: number }[] }>(
            [
                ...branch(first),
                ...rest.map((screener) => ({ $unionWith: { coll: 'AssetInfo', pipeline: branch(screener) } })),
                { $group: { _id: '$Symbol', asset: { $first: '$$ROOT' }, screeners: { $addToSet: '$matchedBy' } } },
                {
                    $replaceWith: {
                        $mergeObjects: ['$asset', { screeners: '$screeners', matches: { $size: '$screeners' } }],
                    },
                },
                // Symbols several screens agree on lead; the rest keep the
                // alphabetical order every other result page uses.
                { $sort: { matches: -1, Symbol: 1 } },
                {
                    $facet: {
                        items: [
                            { $skip: (page - 1) * limit },
                            { $limit: limit },
                            { $unset: ['_id', 'matchedBy', 'matches'] },
                        ],
                        total: [{ $count: 'value' }],
                    },
                },
            ],
            // The group and the sort are both blocking, and the widest possible
            // union is the whole universe — spilling beats failing at 100MB.
            { allowDiskUse: true },
        )
        .toArray();

    const total = result?.total[0]?.value ?? 0;
    const items = (result?.items ?? []).map((asset) => ({ ...toResult(asset, columns), screeners: asset.screeners }));
    return { items, total, page, pages: Math.ceil(total / limit) };
}

async function executeQuery(
    query: Filter<AssetInfoDoc>,
    options: { page: number; limit: number; columns: string[] },
): Promise<ScreenerResultPage> {
    const { page, limit } = options;
    const columns = toResultColumns(options.columns);
    const assets = getDb().collection<AssetInfoDoc>('AssetInfo');
    const projection = buildProjection(columns);

    // An aggregation rather than a find: the projection carries expressions,
    // which a find projection cannot evaluate. `$project` comes after the page
    // has been cut, so only the rows being returned are ever reshaped.
    // Count and page are independent, so they go in parallel rather than
    // waiting on each other — the count is the slower of the two.
    const [items, total] = await Promise.all([
        assets
            .aggregate<AssetInfoDoc>([
                { $match: query },
                { $sort: { Symbol: 1 } },
                { $skip: (page - 1) * limit },
                { $limit: limit },
                { $project: projection },
            ])
            .toArray(),
        assets.countDocuments(query),
    ]);

    return {
        items: items.map((asset) => toResult(asset, columns)),
        total,
        page,
        pages: Math.ceil(total / limit),
    };
}

function buildProjection(columns: readonly ScreenerColumn[]): Record<string, unknown> {
    const projection: Record<string, unknown> = { ...BASE_PROJECTION };
    // Array name → index → the fields wanted from that element. Several columns
    // out of the same quarter cost one rebuilt element between them, not one
    // copy of the array each.
    const indexed = new Map<string, Map<number, Set<string>>>();

    for (const column of columns) {
        const parsed = parseIndexedColumn(column);
        if (parsed === null) {
            projection[column] = 1;
            continue;
        }

        const { array, index, field } = parsed;
        const slots = indexed.get(array) ?? new Map<number, Set<string>>();
        const fields = slots.get(index) ?? new Set<string>();
        fields.add(field);
        slots.set(index, fields);
        indexed.set(array, slots);
    }

    for (const [array, slots] of indexed) {
        const highest = Math.max(...slots.keys());
        projection[array] = Array.from({ length: highest + 1 }, (_slot, index) =>
            pickElementFields(array, index, slots.get(index)),
        );
    }

    return projection;
}

/** `quarterlyFinancials.0.roe` split into its parts, or null when the path is a plain one. */
function parseIndexedColumn(column: string): { array: string; index: number; field: string } | null {
    const groups = INDEXED_COLUMN.exec(column)?.groups;
    if (groups === undefined) return null;

    const { array, index, field } = groups;
    if (array === undefined || index === undefined || field === undefined) return null;

    return { array, index: Number(index), field };
}

/**
 * The requested fields of one array element.
 * The element is taken first and read second: `$quarterlyFinancials.roe` maps
 * the field across the whole array and drops the elements that do not carry it,
 * so its index no longer lines up with the quarter that was asked for.
 */
function pickElementFields(array: string, index: number, fields: Set<string> | undefined): Record<string, unknown> {
    if (fields === undefined) return { $literal: {} };

    return {
        $let: {
            vars: { element: { $arrayElemAt: [`$${array}`, index] } },
            in: Object.fromEntries([...fields].map((field) => [field, `$$element.${field}`])),
        },
    };
}

/**
 * One projected asset as a result row: the base fields, and each selected column
 * read off its AssetInfo path — which may step through an array index, so
 * `quarterlyFinancials.0.roe` comes back flat under its own name.
 */
function toResult(doc: AssetInfoDoc, columns: readonly ScreenerColumn[]): ScreenerResult {
    const cells: ScreenerResult['columns'] = {};
    for (const column of columns) cells[column] = cellOf(column, valueAt(doc, column));
    return {
        symbol: doc.Symbol,
        name: doc.Name ?? null,
        assetType: doc.AssetType ?? null,
        sector: doc.Sector ?? null,
        exchange: doc.Exchange ?? null,
        columns: cells,
    };
}

/** A category column reads as text and every other one as a figure; anything else in either is empty. */
function cellOf(column: ScreenerColumn, value: unknown): number | string | null {
    if (!TEXT_COLUMNS.has(column)) return numeric(value);
    return typeof value === 'string' ? value : null;
}

/** The value at a dotted path, stepping through objects and array indexes. */
function valueAt(doc: unknown, path: string): unknown {
    let cursor = doc;
    for (const segment of path.split('.')) {
        if (isList(cursor)) cursor = cursor[Number(segment)];
        else if (isRecord(cursor)) cursor = cursor[segment];
        else return null;
    }
    return cursor;
}

/** A stored date range: two parseable ISO-8601 strings. */
function isDateRange(value: unknown): value is [string, string] {
    return (
        Array.isArray(value) &&
        value.length === 2 &&
        typeof value[0] === 'string' &&
        typeof value[1] === 'string' &&
        !Number.isNaN(Date.parse(value[0])) &&
        !Number.isNaN(Date.parse(value[1]))
    );
}

function isRange(value: unknown): value is [number, number] {
    return (
        Array.isArray(value) &&
        value.length === 2 &&
        typeof value[0] === 'number' &&
        typeof value[1] === 'number' &&
        Number.isFinite(value[0]) &&
        Number.isFinite(value[1])
    );
}

/** Parse the stored `abv200` / `blwPrice` shorthand into its two parts. */
function parseMaRelation(value: string): { direction: 'abv' | 'blw'; target: string } | null {
    const match = /^(abv|blw)(10|20|50|200|[Pp]rice)$/.exec(value);
    const [, direction, target] = match ?? [];
    if (!isOneOf(MA_DIRECTIONS, direction) || target === undefined) return null;
    return { direction, target: target.toLowerCase() === 'price' ? 'price' : target };
}
