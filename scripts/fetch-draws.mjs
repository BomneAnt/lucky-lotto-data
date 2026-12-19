#!/usr/bin/env node
/**
 * 로또 6/45 당첨번호를 모아 assets/data/draws.json, assets/data/latest.json을 만든다.
 *
 * 사용법:  node scripts/fetch-draws.mjs            (빠진 회차만 추가)
 *          node scripts/fetch-draws.mjs --full     (1회부터 전부 다시 받기)
 *          node scripts/fetch-draws.mjs --out data (다른 폴더에 저장 — 원격 데이터 저장소의 GitHub Actions 가 쓴다)
 *
 * 데이터 출처 (2026-12-01 확인):
 *   - 최신 회차 번호: https://www.dhlottery.co.kr/lt645/result 페이지 안의 기본 회차 값
 *   - 회차 정보: https://www.dhlottery.co.kr/lt645/selectPstLt645InfoNew.do
 *       ?srchDir=older&srchCursorLtEpsd=N  → N보다 작은 회차 10개
 *       ?srchDir=center&srchLtEpsd=N       → N 주변 회차
 *   (예전 주소 common.do?method=getLottoNumber 는 지금은 첫 화면으로 넘어가서 못 쓴다.)
 *
 * 안전 규칙: 무엇이든 실패하면 기존 파일을 건드리지 않고 오류만 남긴 채 끝낸다(exit 1).
 * 이 스크립트는 개발자 PC나 GitHub Actions에서만 돌린다. 앱이 공식 사이트에 직접 접속하지 않는다.
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outIdx = process.argv.indexOf('--out');
const OUT_DIR = outIdx > 0 ? resolve(process.cwd(), process.argv[outIdx + 1]) : resolve(ROOT, 'assets/data');
const DRAWS_PATH = resolve(OUT_DIR, 'draws.json');
const LATEST_PATH = resolve(OUT_DIR, 'latest.json');

const BASE = 'https://www.dhlottery.co.kr';
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (compatible; lotto-data-script/1.0)',
  'X-Requested-With': 'XMLHttpRequest',
  Referer: `${BASE}/lt645/result`,
};
const DELAY_MS = 400; // 사이트에 부담을 주지 않도록 요청 사이에 쉰다
const FULL = process.argv.includes('--full');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchWithRetry(url, asJson, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { headers: HEADERS, redirect: 'manual' });
      if (res.status !== 200) throw new Error(`HTTP ${res.status} (${url})`);
      return asJson ? await res.json() : await res.text();
    } catch (e) {
      lastErr = e;
      await sleep(1000 * (i + 1));
    }
  }
  throw lastErr;
}

async function fetchLatestRound() {
  const html = await fetchWithRetry(`${BASE}/lt645/result`, false);
  const m = html.match(/#opt_val"\)\.val\("(\d{3,5})"\)/);
  if (!m) throw new Error('최신 회차 번호를 결과 페이지에서 찾지 못했어요. 페이지 구조가 바뀌었을 수 있어요.');
  return Number(m[1]);
}

/** cursor 보다 작은 회차 10개를 받는다 */
const fetchOlder = (cursor) => fetchList(`srchDir=older&srchCursorLtEpsd=${cursor}`);
/** round 와 그 아래 회차 몇 개를 받는다 (최신 회차를 받을 때 쓴다) */
const fetchCenter = (round) => fetchList(`srchDir=center&srchLtEpsd=${round}`);

async function fetchList(query) {
  const url = `${BASE}/lt645/selectPstLt645InfoNew.do?${query}`;
  const json = await fetchWithRetry(url, true);
  const list = json?.data?.list;
  if (!Array.isArray(list)) throw new Error(`응답 모양이 예상과 달라요: ${JSON.stringify(json).slice(0, 200)}`);
  return list;
}

function toDraw(x) {
  const ymd = String(x.ltRflYmd);
  const numbers = [x.tm1WnNo, x.tm2WnNo, x.tm3WnNo, x.tm4WnNo, x.tm5WnNo, x.tm6WnNo].map(Number).sort((a, b) => a - b);
  const draw = {
    round: Number(x.ltEpsd),
    date: `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`,
    numbers,
    bonus: Number(x.bnsWnNo),
    prizes: [1, 2, 3, 4, 5].map((rank) => ({
      rank,
      winners: Number(x[`rnk${rank}WnNope`] ?? 0),
      amount: Number(x[`rnk${rank}WnAmt`] ?? 0),
    })),
  };
  // wholEpsdSumNtslAmt = 그 회차 총 판매금액 (rlvtEpsdSumNtslAmt 는 그 절반인 총 당첨금)
  if (x.wholEpsdSumNtslAmt) draw.totalSales = Number(x.wholEpsdSumNtslAmt);
  return draw;
}

function validate(draw) {
  const all = [...draw.numbers, draw.bonus];
  const ok =
    Number.isInteger(draw.round) &&
    draw.round > 0 &&
    /^\d{4}-\d{2}-\d{2}$/.test(draw.date) &&
    all.every((n) => Number.isInteger(n) && n >= 1 && n <= 45) &&
    new Set(all).size === 7;
  if (!ok) throw new Error(`이상한 데이터: ${JSON.stringify(draw)}`);
}

/** 등수별 당첨 정보가 다 나왔는지 (5등 당첨자는 매주 수백만 명이라 0이면 아직 발표 전) */
function prizesReady(draw) {
  const p5 = draw.prizes.find((p) => p.rank === 5);
  return Boolean(p5 && p5.winners > 0 && p5.amount > 0);
}

async function readExisting() {
  if (FULL) return [];
  try {
    return JSON.parse(await readFile(DRAWS_PATH, 'utf8'));
  } catch {
    return [];
  }
}

/** 한 회차 = 한 줄. 파일이 바뀔 때 차이를 보기 쉽게 한다. */
function serialize(draws) {
  return '[\n' + draws.map((d) => '  ' + JSON.stringify(d)).join(',\n') + '\n]\n';
}

async function main() {
  const existing = await readExisting();
  const have = existing.length ? existing[existing.length - 1].round : 0;
  const latest = await fetchLatestRound();
  console.log(`가진 마지막 회차: ${have}회, 사이트 최신 회차: ${latest}회`);

  if (latest <= have) {
    console.log('새 회차가 없어요. 파일을 그대로 둡니다.');
    return;
  }

  const byRound = new Map(existing.map((d) => [d.round, d]));
  // 최신 회차 이상을 커서로 주면 빈 목록이 와서, 첫 묶음은 center 방식으로 받는다
  let first = true;
  let cursor = latest;
  while (cursor - 1 > have || first) {
    const list = first ? await fetchCenter(latest) : await fetchOlder(cursor);
    first = false;
    if (list.length === 0) break;
    for (const x of list) {
      const d = toDraw(x);
      validate(d);
      if (d.round > have) byRound.set(d.round, d);
    }
    cursor = Math.min(...list.map((x) => Number(x.ltEpsd)));
    process.stdout.write(`\r${cursor}회까지 받음...   `);
    await sleep(DELAY_MS);
  }
  process.stdout.write('\n');

  const draws = [...byRound.values()].sort((a, b) => a.round - b.round);
  if (draws.length === 0) throw new Error('받은 회차가 하나도 없어요.');
  // 1회부터 최신 회차까지 빠짐없이 있는지 확인
  for (let i = 0; i < draws.length; i++) {
    if (draws[i].round !== i + 1) throw new Error(`${i + 1}회가 빠져 있어요. 파일을 저장하지 않습니다.`);
  }
  if (draws[draws.length - 1].round !== latest) throw new Error('최신 회차까지 받지 못했어요.');

  // 추첨 직후에는 번호만 나오고 등수별 당첨자 수가 아직 0일 수 있다.
  // 그대로 올리면 같은 회차를 다시 받지 않는 앱이 "당첨자 0명"을 계속 보여 주므로, 다 나올 때까지 그 회차는 저장하지 않는다.
  while (draws.length > have && !prizesReady(draws[draws.length - 1])) {
    console.log(`${draws[draws.length - 1].round}회는 등수별 당첨 정보가 아직 없어요. 다음 실행 때 다시 받아요.`);
    draws.pop();
  }
  if (draws.length <= have) {
    console.log('저장할 새 회차가 없어요. 파일을 그대로 둡니다.');
    return;
  }

  const last = draws[draws.length - 1];
  await mkdir(dirname(DRAWS_PATH), { recursive: true });
  await writeFile(DRAWS_PATH, serialize(draws));
  await writeFile(
    LATEST_PATH,
    JSON.stringify({ round: last.round, date: last.date, count: draws.length, updatedAt: new Date().toISOString() }, null, 2) + '\n',
  );
  console.log(`완료: ${draws.length}개 회차 저장 (최신 ${last.round}회, ${last.date})`);
}

main().catch((e) => {
  console.error('실패:', e.message);
  console.error('기존 데이터 파일은 그대로 두었어요.');
  process.exit(1);
});
