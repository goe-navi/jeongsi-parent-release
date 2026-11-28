/**
 * **데이터를 내보내도 되는지의 판정 — 정본은 이 파일 하나다.**
 *
 * 릴리스 명령(`scripts/product/release.mjs`, 코어의 `scripts/lib/release.mjs` 가 다시 내보낸다)과
 * 업데이트 저장소의 `announce-data.yml` 이 함께 부른다. 두 번째 쓰임 때문에 이 파일은 가져오는 것이 `node:` 모듈뿐이고,
 * 업데이트 저장소에 `.github/announce/judge-data.mjs` 로 혼자 복사된다(그 저장소의 러너에는 Rust 도 코어도 없다).
 *
 * 미래 날짜의 정본은 Rust 의 `sealed::future_data_date_problem_on` 이다. 여기의 [`futureDataDateProblem`] 은 그 JS 사본 **하나뿐**이고,
 * 사례 표 `crates/navi-core/src/data_date_cases.json` 이 둘을 묶는다(`scripts/check/release.mjs`).
 * 버전 꼴의 정본은 Rust 의 `Version::parse` 이고, 사례 표 `version_cases.json` 이 [`parseVersion`] 을 묶는다.
 *
 * 명령줄로 부르면 공개하는 순간의 판정을 한다.
 *
 * ```text
 * node judge-data.mjs <TAG> <new/data.json> [<old/data.json>|- [<old/app.json>]]
 * ```
 *
 * 표준 출력의 마지막 줄이 `announce` 또는 `skip` 이다(`skip` 일 때는 그 앞에 `::warning::` 줄이 있다).
 * 내보내면 안 되면 `::error::<까닭>` 을 내고 1 로 끝난다.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export class ReleaseStop extends Error {
  /** `rule`: "older" | "same" | "schema-down" | "min-app-down" | "schema-up" | "app-first" | "shape" | "future-date" */
  constructor(message, rule) {
    super(message);
    this.rule = rule;
  }
}

/** 데이터 버전의 꼴. 정본은 `crates/navi-core/schema/index.schema.json` 의 설명이다 — yymmddnn 여덟 자리. */
export const DATA_VERSION_RE = /^\d{8}$/;

/** Rust `Version::parse` 와 같은 판정. 맞으면 `[a, b, c]`, 아니면 `null`. */
export function parseVersion(text) {
  if (typeof text !== "string") return null;
  const parts = text.split(".");
  if (parts.length !== 3) return null;
  const out = [];
  for (const part of parts) {
    if (!/^[0-9]+$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

const compareVersions = (a, b) => {
  const x = parseVersion(a);
  const y = parseVersion(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
};

const DAY_MS = 86_400_000;
const KST_MS = 9 * 3_600_000;
/** 미래 날짜를 며칠까지 받는가 — Rust 의 `FUTURE_DATA_DATE_DAYS`. */
const FUTURE_DAYS = 1;

/**
 * Rust `sealed::future_data_date_problem_on` 의 JS 사본(하나뿐). 문구 또는 `null`.
 * 앞 여섯 글자가 (오늘 한국 시간 + 하루)의 yymmdd 보다 **글자로** 크면 문구다. 꼴이 틀리면 `null` 이다(꼴은 다른 판정이 말한다).
 * `Date` 의 UTC 접근자만 사용한다 — 러너의 시간대에 기대지 않는다.
 */
export function futureDataDateProblem(version, nowMs) {
  if (typeof version !== "string" || !DATA_VERSION_RE.test(version)) return null;
  const limitDate = new Date((Math.floor((nowMs + KST_MS) / DAY_MS) + FUTURE_DAYS) * DAY_MS);
  const two = (n) => String(n).padStart(2, "0");
  const limit = `${two(limitDate.getUTCFullYear() % 100)}${two(limitDate.getUTCMonth() + 1)}${two(limitDate.getUTCDate())}`;
  if (version.slice(0, 6) <= limit) return null;
  return `dataVersion '${version}' 의 날짜가 내일(${limit}, 한국 시간)보다 뒤입니다 — 앱은 더 큰 데이터 버전만 받으므로 이 값이 한 번 나가면 그 뒤의 데이터를 모두 받지 않습니다`;
}

const shape = (message) => new ReleaseStop(message, "shape");

/** 버전이 0.0.0 꼴(숫자 셋, 칸마다 0~255)이 아니면 중단한다. */
function mustBeVersion(value, what) {
  if (parseVersion(value) === null) {
    throw shape(`${what} 가 0.0.0 꼴(숫자 셋, 칸마다 0~255)이 아닙니다: '${String(value)}'`);
  }
}

/**
 * 나가 있는 것과 비교한다. `shipped*` 는 없으면 `undefined` 다. `nowMs` 는 **반드시** 받는다(미래 날짜 판정이 사용한다).
 * 비교 앞에 꼴을 본다: 데이터 버전·최소 앱 버전·나가 있는 값들의 꼴, 나가 있는 데이터가 있으면 스키마가 정수인지, 그리고 내려는 데이터의 날짜가 내일보다 뒤가 아닌지.
 * 최소 앱 버전이 나가 있는 앱보다 높으면 아무도 받지 못하고, 데이터 버전이 같거나 낮으면 내지 못한다.
 * 규칙 B — 최소 앱 버전은 늘 내려가지 않는다(스키마와 상관없이): 나가 있는 데이터의 값보다 낮아지면 옛 앱이 못 읽는 데이터를 받게 된다.
 * 규칙 A — 데이터 스키마 버전이 오르면 옛 앱이 그 데이터를 읽지 못하므로, 최소 앱 버전도 나가 있는 데이터의 것보다 올라야 한다.
 * 두 규칙의 조건은 겹치지 않는다(A 는 같음·없음, B 는 내림).
 * 스키마 버전이 내려가는 데이터는 내지 않는다.
 */
export function judgeData({ minApp, version, schema, shippedApp, shippedData, shippedSchema, shippedMinApp, nowMs }) {
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) {
    throw new Error("judgeData 에는 nowMs(밀리초)를 넘겨야 합니다 — 미래 날짜 판정을 빠뜨리지 않으려는 것입니다.");
  }
  if (typeof version !== "string" || !DATA_VERSION_RE.test(version)) throw shape(`내려는 dataVersion 이 여덟 자리 숫자가 아닙니다: '${String(version)}'`);
  if (shippedData !== undefined && (typeof shippedData !== "string" || !DATA_VERSION_RE.test(shippedData))) {
    throw shape(`나가 있는 data.json 의 version 이 여덟 자리 숫자가 아닙니다: '${String(shippedData)}'`);
  }
  const future = futureDataDateProblem(version, nowMs);
  if (future !== null) throw new ReleaseStop(future, "future-date");
  mustBeVersion(minApp, "내려는 minApp");
  if (shippedApp !== undefined) mustBeVersion(shippedApp, "나가 있는 app.json 의 version");
  if (shippedMinApp !== undefined) mustBeVersion(shippedMinApp, "나가 있는 data.json 의 minApp");
  if (shippedData !== undefined) {
    if (!Number.isInteger(schema)) throw shape(`내려는 데이터의 schema 가 정수가 아닙니다: '${String(schema)}'`);
    if (!Number.isInteger(shippedSchema)) throw shape(`나가 있는 data.json 의 schema 가 정수가 아닙니다: '${String(shippedSchema)}'`);
  }

  if (shippedSchema !== undefined && schema < shippedSchema) {
    throw new ReleaseStop(`내려는 데이터의 스키마 버전 ${schema} 이 나가 있는 ${shippedSchema} 보다 낮습니다.`, "schema-down");
  }
  if (shippedMinApp !== undefined && compareVersions(minApp, shippedMinApp) < 0) {
    throw new ReleaseStop(`최소 앱 버전이 나가 있는 데이터의 ${shippedMinApp} 에서 ${minApp} 으로 내려갑니다. 옛 앱이 읽지 못하는 데이터를 받게 되므로 내리지 않습니다.`, "min-app-down");
  }
  if (shippedSchema !== undefined && schema > shippedSchema && (shippedMinApp === undefined || compareVersions(minApp, shippedMinApp) === 0)) {
    throw new ReleaseStop(`데이터 스키마 버전이 ${shippedSchema} 에서 ${schema} 로 올랐는데 minApp(${minApp})이 나가 있는 데이터의 minApp(${shippedMinApp ?? "없음"})보다 높지 않습니다. 스키마 버전 ${schema} 를 읽는 첫 프로그램 버전으로 올려 주십시오.`, "schema-up");
  }
  if (shippedApp !== undefined && compareVersions(minApp, shippedApp) > 0) {
    throw new ReleaseStop(`이 데이터는 프로그램 ${minApp} 이상을 요구하는데 나가 있는 것은 ${shippedApp} 입니다. 앱을 먼저 내 주세요.`, "app-first");
  }
  if (shippedData !== undefined && version < shippedData) {
    throw new ReleaseStop(`내려는 데이터 ${version} 이 나가 있는 ${shippedData} 보다 옛것입니다.`, "older");
  }
  if (shippedData !== undefined && version === shippedData) {
    throw new ReleaseStop(`내려는 데이터 ${version} 이 나가 있는 것과 같은 버전입니다. dataVersion 을 올려 주세요.`, "same");
  }
}

function readJson(text, what) {
  try {
    const value = JSON.parse(text);
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("객체가 아닙니다");
    return value;
  } catch (e) {
    throw shape(`${what} 을 읽지 못했습니다: ${e.message}`);
  }
}

/**
 * **공개하는 순간의 판정.** `"announce"`(`current` 를 바꾼다) 또는 `"skip"`(더 낮은 버전이라 바꾸지 않는다)을 돌려주고,
 * 내보내면 안 되면 `ReleaseStop` 을 던진다. `currentText`·`appText` 는 `current` 에 그 파일이 없으면 `undefined` 다.
 */
export function announceVerdict({ tag, nextText, currentText, appText, nowMs }) {
  const next = readJson(nextText, "새 data.json");
  if (typeof next.version !== "string" || !DATA_VERSION_RE.test(next.version)) throw shape(`새 data.json 의 version 이 여덟 자리 숫자가 아닙니다: '${String(next.version)}'`);
  if (tag !== `data-${next.version}`) throw shape(`공개한 태그(${tag})가 data.json 의 version 으로 지은 data-${next.version} 과 다릅니다.`);
  if (typeof next.tag === "string" && next.tag !== tag) throw shape(`data.json 의 tag(${next.tag})가 공개한 태그(${tag})와 다릅니다.`);

  let app;
  if (appText !== undefined) {
    app = readJson(appText, "current 의 app.json");
    if (typeof app.version !== "string") throw shape("current 의 app.json 에 version 이 없습니다.");
  }
  const mine = { minApp: next.minApp, version: next.version, schema: next.schema, shippedApp: app?.version, nowMs };
  if (currentText === undefined) {
    judgeData(mine);
    return "announce";
  }

  const current = readJson(currentText, "current 의 data.json");
  if (typeof current.version !== "string" || !DATA_VERSION_RE.test(current.version)) {
    throw shape(`나가 있는 data.json 의 version 이 여덟 자리 숫자가 아닙니다: '${String(current.version)}'`);
  }
  // 옛 초안을 나중에 공개해도 교사의 데이터를 낮은 버전으로 되돌리지 않는다 — 다른 판정보다 앞이다(옛 초안은 스키마도 낮기 마련이다).
  if (next.version < current.version) return "skip";
  if (next.version === current.version) {
    const future = futureDataDateProblem(next.version, nowMs);
    if (future !== null) throw new ReleaseStop(future, "future-date");
    // 실패한 실행을 다시 실행하는 길이다 — 같은 글이면 다시 올린다.
    if (nextText === currentText) return "announce";
    throw new ReleaseStop(`current 에 이미 같은 버전 ${current.version} 이 있는데 data.json 의 내용이 다릅니다. dataVersion 을 올려 새 버전으로 내 주세요.`, "same");
  }
  judgeData({ ...mine, shippedData: current.version, shippedSchema: current.schema, shippedMinApp: current.minApp });
  return "announce";
}

function main(argv) {
  const [tag, newPath, oldPath, appPath] = argv;
  if (!tag || !newPath) {
    console.error("사용법: node judge-data.mjs <TAG> <new/data.json> [<old/data.json>|- [<old/app.json>]]");
    return 2;
  }
  const read = (p) => (p === undefined || p === "-" ? undefined : readFileSync(p, "utf8"));
  try {
    const verdict = announceVerdict({ tag, nextText: readFileSync(newPath, "utf8"), currentText: read(oldPath), appText: read(appPath), nowMs: Date.now() });
    if (verdict === "skip") console.log(`::warning::current 에 더 높은 데이터 버전이 있어 ${tag} 는 공개하지 않습니다.`);
    console.log(verdict);
    return 0;
  } catch (e) {
    if (!(e instanceof ReleaseStop)) throw e;
    console.log(`::error::${e.message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
