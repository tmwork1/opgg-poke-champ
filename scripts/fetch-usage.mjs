#!/usr/bin/env node
// OP.GG Pokemon Champions のシングル使用率を取得し、日付ごとのスナップショット JSON として保存する。
//   data/YYYY-MM-DD.json  その日のスナップショット(同じ日に再実行すると上書き)
//   data/latest.json           最新スナップショットの複製(git 上は同一 blob なので容量は増えない)
// 日付は取得時刻の JST。OP.GG の HTML 構造に依存するため、取得に失敗した種族が1件でもあれば保存せず終了コード1で終わる。
import { mkdir, readFile, writeFile } from 'node:fs/promises';

const ORIGIN = 'https://op.gg';
const BASE = '/ja/pokemon-champions';
const MAP = new URL('../config/opgg-champions-pokemon-map.json', import.meta.url);
const DATA = new URL('../data/', import.meta.url);
const LABEL = { moves: 'わざ', items: '持ち物', abilities: '特性', natures: '性格補正', evs: '努力値', teammates: '選出ポケモン' };
const EVS = [['hp', 'HP'], ['attack', 'こうげき'], ['defense', 'ぼうぎょ'], ['specialAttack', 'とくこう'], ['specialDefense', 'とくぼう'], ['speed', 'すばやさ']];
const RETRIES = 3;

function options(argv) {
  const result = { limit: Infinity, delayMs: 350, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--help' || flag === '-h') {
      console.log('Usage: node scripts/fetch-usage.mjs [--limit n] [--delay-ms n] [--out path]');
      console.log('--out を指定すると data/ ではなくそのパスにだけ書き出す(動作確認用)。');
      process.exit(0);
    }
    const value = argv[++i];
    if (flag === '--out') { if (!value) throw new Error('--out requires a path'); result.out = value; continue; }
    const key = { '--limit': 'limit', '--delay-ms': 'delayMs' }[flag];
    if (!key || !value) throw new Error('Invalid option: ' + flag);
    result[key] = Number(value);
    if (!Number.isInteger(result[key]) || result[key] < 0 || (key === 'limit' && result[key] < 1)) throw new Error(flag + ' must be a positive integer');
  }
  return result;
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function get(url) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const res = await fetch(url, { headers: { accept: 'text/html,application/xhtml+xml', 'accept-language': 'ja-JP,ja;q=0.9', cookie: '_opbt=sb' } });
      if (!res.ok) throw new Error(res.status + ' ' + res.statusText + ': ' + url);
      return await res.text();
    } catch (error) {
      if (attempt >= RETRIES) throw error;
      await sleep(2000 * attempt);
    }
  }
}

function text(html) { return html.replace(/<!--.*?-->/gs, '').replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/\s+/g, ' ').trim(); }
// OP.GG は技名・持ち物名・種族名の英数字や記号を全角で表記する(「１０まんボルト」「ＤＤラリアット」「ポリゴンＺ」)。
// 利用側のマスターデータ(jpoke 由来)は半角なので、name は全角英数記号(U+FF01–FF5E)と全角スペースを半角へ揃える。
// カタカナは対象外(半角カナにはしない)。sourceName は OP.GG の表記そのままを残す。
function halfWidth(value) { return value.replace(/[！-～]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0)).replace(/　/g, ' '); }
function section(html, label) {
  const start = html.indexOf('>' + label + '</div>');
  if (start < 0) return '';
  const after = start + label.length + 6;
  // 終端は次のセクション見出し。旧マークアップ(text-indigo-50 の見出し)と新マークアップ(data-slot="card-title")の早い方で切る。
  // 2026-12 の OP.GG 改修で旧マーカーが消え、終端が見つからずページ末尾(勝ちやすい相手 等)まで取り込んでいた。
  const ends = [html.indexOf('text-center text-sm font-semibold text-indigo-50">', after), html.indexOf('data-slot="card-title"', after)].filter((index) => index >= 0);
  return html.slice(after, ends.length ? Math.min(...ends) : html.length);
}
function divAt(html, start) {
  const tags = /<\/?div\b[^>]*>/g; tags.lastIndex = start; let depth = 0; let tag;
  while ((tag = tags.exec(html))) { depth += tag[0][1] === '/' ? -1 : 1; if (depth === 0) return html.slice(start, tags.lastIndex); }
  throw new Error('Unclosed usage entry');
}
function cards(html) {
  const result = []; const re = /<div\b(?=[^>]*\bclass="[^"]*\brelative\b[^"\n]*\bgrid\b[^"\n]*\bmin-h-16\b)[^>]*>/g; let match;
  while ((match = re.exec(html))) { const card = divAt(html, match.index); result.push(card); re.lastIndex = match.index + card.length; }
  return result;
}
// OP.GGは0.05%未満を「0%」と表示する。0 は「非公開」ではなく実測値なので、match 失敗時のみ null にする。
function rankRate(card) { const value = text(card); const rate = value.match(/(\d+(?:\.\d+)?)%/)?.[1]; return { rank: Number(value.match(/^(\d+)\s/)?.[1]) || null, usageRate: rate === undefined ? null : Number(rate) }; }
// 名前の span は 2026-12 の OP.GG 改修で font-semibold → font-medium に変わった。威力等のバッジ内 span(class="truncate" のみ)を拾わないよう font-* 指定は残す。
function label(card) { const match = card.match(/<span\b[^>]*class="[^"]*\btruncate\b[^"]*\bfont-(?:semibold|medium)\b[^"]*"[^>]*>([^<]+)<\/span>/); return match ? text(match[1]) : null; }
// 選出ポケモン(teammates)カードは対象の /pokedex/<slug> へのリンクを持つ。moves/items等のカードは持たないため slug は null になる。
function cardSlug(card) { const match = card.match(new RegExp(BASE.replaceAll('/', '\\/') + '\\/pokedex\\/([^"?#/]+)')); return match ? match[1] : null; }
// 選出ポケモン欄の種族名もページ自身の種族名と同じ表記ゆれを持つため、カード内リンクの slug に nameMap を適用する。
function entries(html, heading, nameMap) { return cards(section(html, heading)).map((card) => { const slug = cardSlug(card); return { ...rankRate(card), name: halfWidth((slug && nameMap.get(slug)) ?? label(card) ?? ''), ...(slug ? { slug } : {}) }; }).filter((entry) => entry.name); }
// 複数の slug が同じ名前に変換される場合(例: greninja と greninja-battle-bond → ゲッコウガ)、選出ポケモン欄に同名が並ぶ。
// 1チームに同じ種族は1体しか入らないので、採用率は単純に合算できる。合算後は採用率の降順で順位を振り直す。
function mergeTeammates(list) {
  const merged = new Map();
  for (const entry of list) {
    const found = merged.get(entry.name);
    if (!found) { merged.set(entry.name, { ...entry }); continue; }
    found.usageRate = found.usageRate === null || entry.usageRate === null ? null : Math.round((found.usageRate + entry.usageRate) * 10) / 10;
  }
  if (merged.size === list.length) return list;
  return [...merged.values()].sort((a, b) => (b.usageRate ?? -1) - (a.usageRate ?? -1)).map((entry, index) => ({ ...entry, rank: index + 1 }));
}
function evEntries(html) {
  return cards(section(html, LABEL.evs)).map((card) => {
    const values = Object.fromEntries(EVS.map(([key, japanese]) => { const found = card.match(new RegExp('>' + japanese + '</span><span[^>]*>(\\d+)</span>')); return [key, found ? Number(found[1]) : null]; }));
    return { ...rankRate(card), values };
  }).filter((entry) => Object.values(entry.values).some((value) => value !== null));
}
function parse(html, nameMap) {
  const rendered = html.replace(/<!--.*?-->/gs, ' ');
  return { updatedAt: text(rendered.match(/更新日\s*([^<]{1,80})/)?.[1] ?? '') || null, moves: entries(html, LABEL.moves, nameMap), items: entries(html, LABEL.items, nameMap), abilities: entries(html, LABEL.abilities, nameMap), natures: entries(html, LABEL.natures, nameMap), evs: evEntries(html), teammates: mergeTeammates(entries(html, LABEL.teammates, nameMap)) };
}
function name(html) { return text(html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/)?.[1] ?? '').replace(/^#\d+\s*/, '') || null; }
function slugs(html) { const re = new RegExp(BASE.replaceAll('/', '\\/') + '\\/pokedex\\/([^"?#/]+)', 'g'); return [...new Set([...html.matchAll(re)].map((match) => match[1]))]; }
// tierページの埋め込みJSON(seasons[].formats.single.rankings[])から順位を読む。
// 詳細ページへのリンク出現順は順位の契約ではないため、ここで得たrankを唯一の並び基準にする。
function tierRankings(html) {
  const payload = html.replaceAll('\\"', '"');
  const rankings = new Map();
  for (const match of payload.matchAll(/"rank":(\d+),"key":"([^"]+)"/g)) {
    const rank = Number(match[1]);
    if (Number.isInteger(rank) && rank > 0 && !rankings.has(match[2])) rankings.set(match[2], rank);
  }
  return rankings;
}
function currentSeason(html) {
  const payload = html.replaceAll('\\"', '"');
  const match = payload.match(/"seasons":\[\{"id":"([^"]+)","label":"([^"]+)","comparisonLabel"/);
  if (!match) throw new Error('Current season was not found in the OP.GG tier payload.');
  return { id: match[1], label: match[2] };
}
function jstDate(date) { return new Date(date.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10); }
// 1種族1行にして、日ごとの差分が種族単位で読めるようにする。
function serialize(snapshot) {
  const { pokemon, ...head } = snapshot;
  const headJson = JSON.stringify(head);
  return headJson.slice(0, -1) + ',"pokemon":[\n' + pokemon.map((entry) => JSON.stringify(entry)).join(',\n') + '\n]}\n';
}

async function main() {
  const config = options(process.argv.slice(2));
  const startedAt = new Date();
  const mapConfig = JSON.parse(await readFile(MAP, 'utf8'));
  const nameMap = new Map(Object.entries(mapConfig.pokemon));
  // skip の slug は種族ページを取得しない(別 slug のデータに集約する。理由は対応表に記載)。
  const skip = new Set(Object.keys(mapConfig.skip ?? {}));
  const tier = await get(ORIGIN + BASE + '/tier');
  const season = currentSeason(tier);
  const rankings = tierRankings(tier);
  const found = slugs(tier).filter((slug) => rankings.has(slug) && !skip.has(slug)).sort((a, b) => rankings.get(a) - rankings.get(b)).slice(0, config.limit);
  if (!found.length) throw new Error('No ranked Pokemon detail URLs found.');

  console.log('Fetching ' + found.length + ' Pokemon (season ' + season.label + ')...');
  const pokemon = []; const failures = [];
  for (const [index, slug] of found.entries()) {
    const progress = '[' + (index + 1) + '/' + found.length + '] ' + slug;
    try {
      const html = await get(ORIGIN + BASE + '/pokedex/' + slug);
      await sleep(config.delayMs);
      const sourceName = name(html);
      if (!sourceName) throw new Error('Pokemon name was not found in the page.');
      const single = parse(html, nameMap);
      if (!single.moves.length) throw new Error('No move usage was parsed (OP.GG markup may have changed).');
      pokemon.push({ slug, name: halfWidth(nameMap.get(slug) ?? sourceName), sourceName, rank: rankings.get(slug), single });
      console.log(progress);
    } catch (error) {
      failures.push(slug);
      console.error(progress + ' failed: ' + error.message);
    }
  }
  if (failures.length) throw new Error(failures.length + ' Pokemon failed; snapshot was not written. Failed slugs: ' + failures.join(', '));
  // 同名の種族エントリが2件あると利用側で片方が上書きされる。対応表(skip)で片方を外すまで保存しない。
  const seen = new Map();
  for (const entry of pokemon) {
    if (seen.has(entry.name)) throw new Error('Duplicate Pokemon name "' + entry.name + '" for ' + seen.get(entry.name) + ' and ' + entry.slug + '. Add one of them to skip in ' + MAP.pathname);
    seen.set(entry.name, entry.slug);
  }

  const fetchedAt = new Date().toISOString();
  const date = jstDate(startedAt);
  const body = serialize({ schemaVersion: 1, date, fetchedAt, source: ORIGIN + BASE, format: 'single', season, pokemon });
  if (config.out) {
    await writeFile(config.out, body, 'utf8');
    console.log('Wrote ' + config.out);
    return;
  }
  await mkdir(DATA, { recursive: true });
  await writeFile(new URL(date + '.json', DATA), body, 'utf8');
  await writeFile(new URL('latest.json', DATA), body, 'utf8');
  console.log('Wrote data/' + date + '.json and data/latest.json (' + pokemon.length + ' Pokemon).');
}

main().catch((error) => { console.error('Collection failed: ' + error.message); process.exitCode = 1; });
