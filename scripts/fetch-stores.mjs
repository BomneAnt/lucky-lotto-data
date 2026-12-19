#!/usr/bin/env node
/**
 * 로또 판매점과 당첨 판매점을 모아 assets/data/stores.json, assets/data/winners.json을 만든다.
 *
 * 사용법:  node scripts/fetch-stores.mjs              (판매점 전체 + 당첨 판매점은 빠진 회차만)
 *          node scripts/fetch-stores.mjs --full       (당첨 판매점도 처음부터 다시)
 *          node scripts/fetch-stores.mjs --winners    (당첨 판매점만 갱신, 판매점 목록은 그대로)
 *          node scripts/fetch-stores.mjs --winners --out data
 *              (다른 폴더에 저장 — 원격 데이터 저장소의 GitHub Actions 가 쓴다. 그 폴더의 latest.json·draws.json 을 기준으로
 *               winners.json 과 작은 winners-latest.json 을 만든다. 판매점 목록이 없으면 받지 않고 당첨 판매점만 갱신)
 *
 * 1등 당첨자가 있는 회차인데 판매점 목록이 아직 비어 있으면(사이트 발표 전) 그 회차부터는 받지 않고 멈춘다.
 * 다음 실행 때 다시 받는다.
 *
 * 데이터 출처 (2026-12-01 확인, robots.txt 허용 경로):
 *   - 판매점: https://www.dhlottery.co.kr/prchsplcsrch/selectLtShp.do  (로또 6/45 판매점, 한 번에 10곳씩)
 *   - 당첨 판매점: https://www.dhlottery.co.kr/wnprchsplcsrch/selectLtWnShp.do?srchWnShpRnk=all&srchLtEpsd=N
 *     (262회부터 자료가 있다. 그 전 회차는 사이트에도 없다.)
 *
 * 크기를 줄이려고 1등은 전 회차, 2등은 최근 RANK2_ROUNDS회만 남긴다.
 * 안전 규칙: 실패하면 기존 파일을 건드리지 않고 exit 1. 앱은 사이트에 직접 접속하지 않는다.
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outIdx = process.argv.indexOf('--out');
const OUT_MODE = outIdx > 0;
const OUT_DIR = OUT_MODE ? resolve(process.cwd(), process.argv[outIdx + 1]) : resolve(ROOT, 'assets/data');
const STORES_PATH = resolve(OUT_DIR, 'stores.json');
const WINNERS_PATH = resolve(OUT_DIR, 'winners.json');
const WINNERS_LATEST_PATH = resolve(OUT_DIR, 'winners-latest.json');
const LATEST_PATH = resolve(OUT_DIR, 'latest.json');
const DRAWS_PATH = resolve(OUT_DIR, 'draws.json');
// 받는 도중 멈춰도 이어서 받을 수 있게 진행 상황을 여기에 둔다 (git 제외)
const PROGRESS_DIR = resolve(ROOT, 'scripts/.cache');
const PROGRESS_PATH = resolve(PROGRESS_DIR, 'stores-progress.json');

const BASE = 'https://www.dhlottery.co.kr';
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (compatible; lotto-data-script/1.0)',
  'X-Requested-With': 'XMLHttpRequest',
  Accept: 'application/json',
};
// 사이트에 부담을 주지 않도록 요청 사이에 넉넉히 쉰다.
// (2026-12-01: 0.3초 간격으로 500번쯤 보냈더니 사이트가 한동안 이 컴퓨터의 접속을 막았다)
const DELAY_MS = 1500;
const FIRST_ROUND = 262;
const RANK2_ROUNDS = 100;
const FULL = process.argv.includes('--full');
const WINNERS_ONLY = process.argv.includes('--winners');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const politeSleep = () => sleep(DELAY_MS + Math.random() * 700);
const round6 = (x) => Math.round(Number(x) * 1e6) / 1e6;

async function getJson(path, referer) {
  let lastErr;
  // 응답이 없으면 1분, 2분, 4분 쉬었다가 다시 해 본다
  for (let i = 0; i < 4; i++) {
    try {
      const res = await fetch(`${BASE}${path}`, {
        headers: { ...HEADERS, Referer: `${BASE}${referer}` },
        redirect: 'manual',
        signal: AbortSignal.timeout(20000),
      });
      if (res.status !== 200) throw new Error(`HTTP ${res.status} (${path})`);
      const json = await res.json();
      if (!json?.data) throw new Error(`data 없음 (${path})`);
      return json.data;
    } catch (e) {
      lastErr = e;
      if (i < 3) {
        const wait = 60000 * 2 ** i;
        console.log(`  응답이 없어요 (${e.message}). ${wait / 60000}분 쉬었다가 다시 해 볼게요…`);
        await sleep(wait);
      }
    }
  }
  throw lastErr;
}

const clean = (s) => (s ?? '').replace(/\s+/g, ' ').trim();
const validCoord = (lat, lon) => lat > 33 && lat < 39 && lon > 124 && lon < 132;

// ───────────── 판매점 ─────────────

/** [id, 이름, 도로명 주소, 위도, 경도, 전화] */
function toStore(s) {
  const lat = round6(s.shpLat);
  const lon = round6(s.shpLot);
  return [String(s.ltShpId), clean(s.conmNm), clean(s.bplcRdnmDaddr), lat, lon, clean(s.shpTelno)];
}

async function loadProgress() {
  return (await readJson(PROGRESS_PATH, null)) ?? { storePages: {}, total: 0, winRounds: {} };
}
async function saveProgress(pr) {
  await mkdir(PROGRESS_DIR, { recursive: true });
  await writeFile(PROGRESS_PATH, JSON.stringify(pr));
}

async function fetchStores(pr) {
  const q = (page) =>
    `/prchsplcsrch/selectLtShp.do?l645LtNtslYn=Y&l520LtNtslYn=N&st5LtNtslYn=N&st10LtNtslYn=N&st20LtNtslYn=N` +
    `&cpexUsePsbltyYn=N&pageNum=${page}&recordCountPerPage=10&pageCount=5&srchCtpvNm=&srchSggNm=`;
  if (!pr.total) {
    const first = await getJson(q(1), '/prchsplcsrch/home');
    pr.total = first.total;
    pr.storePages[1] = first.list.map(toStore);
    await saveProgress(pr);
  }
  const total = pr.total;
  const pages = Math.ceil(total / 10);
  const done = Object.keys(pr.storePages).length;
  if (done > 1) console.log(`  이어서 받기: ${done}/${pages}쪽은 이미 받았어요`);
  for (let p = 1; p <= pages; p++) {
    if (pr.storePages[p]) continue;
    await politeSleep();
    const data = await getJson(q(p), '/prchsplcsrch/home');
    pr.storePages[p] = data.list.map(toStore);
    if (p % 10 === 0) await saveProgress(pr);
    if (p % 50 === 0) console.log(`  판매점 ${p}/${pages}쪽`);
  }
  await saveProgress(pr);
  const byId = new Map();
  for (const list of Object.values(pr.storePages)) for (const s of list) byId.set(s[0], s);
  const stores = [...byId.values()].filter((s) => s[1] && validCoord(s[3], s[4]));
  // 쪽을 넘기는 사이 목록이 조금 바뀔 수 있어 약간의 차이는 허용한다
  if (stores.length < total * 0.97) throw new Error(`판매점이 너무 적어요: ${stores.length} / ${total}`);
  stores.sort((a, b) => a[0].localeCompare(b[0]));
  return { total, stores };
}

// ───────────── 당첨 판매점 ─────────────

const MODE = { Q: 'A', M: 'M', S: 'S' }; // 자동 / 수동 / 반자동

async function fetchWinnersOf(round) {
  const data = await getJson(
    `/wnprchsplcsrch/selectLtWnShp.do?srchWnShpRnk=all&srchLtEpsd=${round}&srchShpLctn=`,
    '/wnprchsplcsrch/home',
  );
  return data.list.map((w) => ({
    round,
    rank: Number(w.wnShpRnk),
    id: String(w.ltShpId),
    mode: MODE[w.atmtPsvYn] ?? '',
    shop: [clean(w.shpNm), clean(w.shpAddr), round6(w.shpLat), round6(w.shpLot)],
  }));
}

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return fallback;
  }
}

async function main() {
  const drawLatest = (await readJson(LATEST_PATH, null))?.round;
  if (!drawLatest) throw new Error(`${LATEST_PATH} 이 없어요. 먼저 npm run data:update 를 돌려 주세요.`);
  // 회차별 1등 당첨자 수 (판매점 목록이 아직 발표 전인지 가려내려고)
  const rank1Winners = new Map(
    ((await readJson(DRAWS_PATH, [])) ?? []).map((d) => [d.round, d.prizes?.find((p) => p.rank === 1)?.winners ?? 0]),
  );

  const pr = await loadProgress();

  // 1) 판매점 목록
  let storesFile = await readJson(STORES_PATH, null);
  // 원격 저장소(--out)에는 판매점 목록이 없다: 받지 않고 당첨 판매점만 갱신한다
  const skipStores = WINNERS_ONLY && !storesFile && OUT_MODE;
  if (!skipStores && (!WINNERS_ONLY || !storesFile)) {
    console.log('판매점 목록을 받는 중… (20~30분 걸려요. 멈추면 다시 돌리면 이어서 받아요)');
    const { total, stores } = await fetchStores(pr);
    storesFile = { updatedAt: new Date().toISOString().slice(0, 10), total, stores };
    console.log(`판매점 ${stores.length}곳`);
  }
  const storeIds = new Set(storesFile ? storesFile.stores.map((s) => s[0]) : []);

  // 2) 당첨 판매점 (빠진 회차만)
  const old = FULL ? null : await readJson(WINNERS_PATH, null);
  const wins = old ? [...old.wins] : [];
  const shops = old ? { ...old.shops } : {};
  const start = old ? old.latest + 1 : FIRST_ROUND;
  let latest = old ? old.latest : FIRST_ROUND - 1;
  if (start <= drawLatest) console.log(`당첨 판매점 ${start}~${drawLatest}회를 받는 중…`);
  for (let r = start; r <= drawLatest; r++) {
    let list = pr.winRounds[r];
    if (!list) {
      await politeSleep();
      list = (await fetchWinnersOf(r)).filter((w) => w.rank === 1 || w.rank === 2);
      // 1등이 나온 회차인데 판매점이 비어 있으면 사이트 발표 전 — 여기서 멈추고 다음에 다시 받는다
      if ((rank1Winners.get(r) ?? 1) > 0 && !list.some((w) => w.rank === 1)) {
        console.log(`${r}회 당첨 판매점은 아직 발표 전이에요. ${r - 1}회까지만 저장해요.`);
        break;
      }
      pr.winRounds[r] = list;
      if (r % 10 === 0) await saveProgress(pr);
    }
    latest = r;
    for (const w of list) {
      if (w.rank !== 1 && w.rank !== 2) continue;
      wins.push([w.round, w.rank, w.id, w.mode]);
      if (!shops[w.id]) shops[w.id] = w.shop;
    }
    if ((r - start) % 100 === 99) console.log(`  ${r}회까지`);
  }
  await saveProgress(pr);

  // 2등은 최근 회차만 남긴다
  const keepFrom = latest - RANK2_ROUNDS + 1;
  const kept = wins.filter((w) => w[1] === 1 || w[0] >= keepFrom);
  kept.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2].localeCompare(b[2]));
  // 지금 판매점 목록에 없는 곳(폐업 등)만 이름·주소를 따로 둔다
  const used = new Set(kept.map((w) => w[2]));
  const extra = {};
  for (const id of [...used].sort()) if (!storeIds.has(id) && shops[id]) extra[id] = shops[id];

  if (old && latest === old.latest && WINNERS_ONLY) {
    console.log(`새로 받은 회차가 없어요 (당첨 판매점 ${latest}회까지).`);
    if (OUT_MODE) await writeWinnersLatest(old.latest, old.updatedAt);
    return;
  }

  const rank1Rounds = new Set(kept.filter((w) => w[1] === 1).map((w) => w[0]));
  if (rank1Rounds.size < (latest - FIRST_ROUND) * 0.9) {
    throw new Error(`1등 판매점이 있는 회차가 너무 적어요: ${rank1Rounds.size}`);
  }

  const winnersFile = {
    updatedAt: new Date().toISOString().slice(0, 10),
    from: FIRST_ROUND,
    latest,
    rank2From: keepFrom,
    // [회차, 등수, 판매점 id, 자동A/수동M/반자동S]
    wins: kept,
    // 판매점 목록에 없는 판매점: id → [이름, 주소, 위도, 경도]
    shops: extra,
  };

  // 한 줄에 하나씩 써서 git 변경 내용을 보기 쉽게 한다
  const lines = (arr) => arr.map((x) => '  ' + JSON.stringify(x)).join(',\n');
  if (storesFile && !skipStores) {
    await writeFile(
      STORES_PATH,
      `{"updatedAt":${JSON.stringify(storesFile.updatedAt)},"total":${storesFile.total},"stores":[\n${lines(storesFile.stores)}\n]}\n`,
    );
  }
  const extraLines = Object.entries(extra)
    .map(([k, v]) => `  ${JSON.stringify(k)}:${JSON.stringify(v)}`)
    .join(',\n');
  await writeFile(
    WINNERS_PATH,
    `{"updatedAt":${JSON.stringify(winnersFile.updatedAt)},"from":${FIRST_ROUND},"latest":${latest},"rank2From":${keepFrom},"wins":[\n${lines(kept)}\n],"shops":{\n${extraLines}\n}}\n`,
  );
  if (OUT_MODE) await writeWinnersLatest(latest, winnersFile.updatedAt);
  await rm(PROGRESS_PATH, { force: true }); // 다 받았으면 진행 기록은 지운다
  console.log(
    `완료: ${storesFile ? `판매점 ${storesFile.stores.length}곳, ` : ''}당첨 판매점 ${latest}회까지, 당첨 기록 ${kept.length}건 (목록 밖 판매점 ${Object.keys(extra).length}곳)`,
  );
}

/** 앱이 큰 winners.json 을 받을지 먼저 보는 작은 파일 */
async function writeWinnersLatest(latest, updatedAt) {
  await writeFile(WINNERS_LATEST_PATH, `${JSON.stringify({ latest, updatedAt }, null, 2)}\n`);
}

main().catch((e) => {
  console.error('실패:', e.message);
  console.error('기존 파일은 그대로 두었어요. 받은 만큼은 scripts/.cache에 남아 있어서, 나중에 다시 돌리면 이어서 받아요.');
  process.exit(1);
});
