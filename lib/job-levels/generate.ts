// 직무 성과책임 10레벨 표 — AI 생성과 O*NET 참고 직업 조회.
//
// 역할 분담
//   AI는 (1) 업무(성과영역) 목록·업무 목적 제안, (2) 업무별 L1~L10 문장 작성만 한다.
//   표 형식은 화면 코드가 규칙으로 처리한다.
//
// 요청을 나누는 이유
//   직무 하나에 문장이 수십~백 개가 넘는다. 한 번에 만들면 Vercel 요청당 60초 제한에 걸리고 품질도 떨어지므로,
//   앱 빌더의 단계별 분석(/api/spec-stage)처럼 업무마다 별도 요청으로 만든다.

import { GoogleGenerativeAI, SchemaType, type ResponseSchema } from "@google/generative-ai";
import { trackedGenerate } from "@/lib/llm-usage";
import { EXAMPLES, LEVELS, MAX_LEVEL, type JobArea, type LevelSentence } from "./levels";

const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash";
const THINKING_BUDGET = Number(process.env.GEMINI_THINKING_BUDGET ?? 0);

// 응답 모양을 스키마로 고정한다.
// 스키마 없이 JSON 만 요구했을 때, 같은 입력에서도 가끔 키 이름이 바뀌어 영역을 하나도 읽지 못한 적이 있다(2026-11-13 로컬 테스트).
const str = { type: SchemaType.STRING } as const;
const int = { type: SchemaType.INTEGER } as const;
const AREAS_SCHEMA: ResponseSchema = {
  type: SchemaType.OBJECT,
  properties: {
    areas: {
      type: SchemaType.ARRAY,
      items: {
        type: SchemaType.OBJECT,
        properties: { name: str, purpose: str, onetKeyword: str },
        required: ["name", "purpose", "onetKeyword"],
      },
    },
  },
  required: ["areas"],
};
const LEVELS_SCHEMA: ResponseSchema = {
  type: SchemaType.OBJECT,
  properties: {
    levels: {
      type: SchemaType.ARRAY,
      items: {
        type: SchemaType.OBJECT,
        properties: { level: int, accountability: str, meaning: str, condition: str },
        required: ["level", "accountability", "meaning", "condition"],
      },
    },
  },
  required: ["levels"],
};

function jsonModel(temperature: number, schema: ResponseSchema, model = MODEL) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("GEMINI_API_KEY 누락");
  return new GoogleGenerativeAI(key).getGenerativeModel({
    model,
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: schema,
      maxOutputTokens: 16384,
      temperature,
      // Pro 모델은 생각 단계를 끌 수 없어(0이면 오류) 최소한으로 준다.
      thinkingConfig: { thinkingBudget: /pro/.test(model) ? Math.max(THINKING_BUDGET, 1024) : THINKING_BUDGET },
    } as any,
  });
}

// 스키마가 지켜지지 않은 경우를 대비해, 정해진 키가 없으면 응답 안의 첫 배열을 쓴다.
function listOf(out: any, key: string): any[] {
  if (Array.isArray(out)) return out;
  if (Array.isArray(out?.[key])) return out[key];
  const first = out && typeof out === "object" ? Object.values(out).find(Array.isArray) : undefined;
  return Array.isArray(first) ? first : [];
}

function parseJson(text: string): any {
  const t = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  return JSON.parse(t);
}

// Gemini 의 503(과부하)·429(한도)·500 은 잠깐 뒤 다시 부르면 대개 성공한다.
// 실제 테스트에서 영역 12개 생성 중 503 이 한 번 났다. 요청당 60초 안에 들어오도록 두 번까지만 다시 시도한다.
const TRANSIENT = /\b(429|500|503)\b|overloaded|unavailable|RESOURCE_EXHAUSTED/i;

async function askJson(prompt: string, temperature: number, schema: ResponseSchema, model?: string): Promise<any> {
  const waits = [1500, 4000];
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await trackedGenerate(jsonModel(temperature, schema, model), {
        contents: [{ role: "user", parts: [{ text: prompt }] }],
      });
      return parseJson(res.response.text());
    } catch (e: any) {
      const msg = String(e?.message || e);
      const badJson = e instanceof SyntaxError; // 응답이 중간에 끊긴 경우 — 다시 부르면 대개 정상
      if (attempt >= waits.length || !(badJson || TRANSIENT.test(msg))) {
        if (badJson) throw new Error("AI 응답을 읽지 못했습니다. 다시 시도해 주세요.");
        throw new Error(TRANSIENT.test(msg) ? "AI 서버가 잠시 혼잡합니다. 잠시 후 다시 시도해 주세요." : msg);
      }
      await new Promise((r) => setTimeout(r, waits[attempt]));
    }
  }
}

const clean = (v: unknown, max: number) =>
  String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

const LEVEL_TABLE = LEVELS.map(
  (l) => `L${l.level} | ${l.name} | ${l.definition} | ${l.requirement} | ${l.question}`,
).join("\n");
const GROUPS = "L1~2 최소 수행, L3~4 기본 수준, L5~6 개선·변화, L7~8 새로운 기준 창출, L9~10 최고 성과책임";

// ── 1단계: 업무(성과영역) 구조화 ────────────────────────────────

export type AreasInput = { jobName: string; industry: string; kraText: string };

export async function proposeAreas(input: AreasInput): Promise<JobArea[]> {
  const prompt = `당신은 HRCoach 10레벨 성과책임 기준을 따르는 직무분석 전문가입니다.
아래 직무를 독립된 업무(성과영역, KRA)로 구조화하고, 업무마다 그 업무가 왜 있는지(업무 목적)를 한 문장으로 쓰세요.

## 직무
- 직무명: ${input.jobName}
- 산업·회사 특성: ${input.industry || "(입력 없음)"}
- 사용자가 적은 KRA·주요 업무:
${input.kraText || "(입력 없음)"}

## 규칙
1. 사용자가 적은 KRA는 빠짐없이 업무로 살린다. 이름은 짧은 명사구로 다듬는다(예: '구매 및 원부자재 공급망 관리').
   이름도 쉬운 우리말로 쓴다. 영어 단어(Engagement 등)와 '리스크·전적' 같은 말 대신 '몰입', '위험', '소속 이동'처럼 쓰고, 약어는 ERP처럼 널리 쓰는 것만 쓴다.
2. 적은 KRA가 직무의 핵심을 다 덮지 못하면, 이 직무에서 통상 독립 성과가 성립하는 업무를 보완해 전체 8~18개로 만든다.
3. 세부 작업(Task)을 별도 업무로 과도하게 쪼개지 않는다. 최종 결과가 같으면 하나의 업무로 묶는다.
4. purpose(업무 목적)에는 이 업무가 누구에게 어떤 결과를 주려고 있는지를 초보 직장인도 이해하는 쉬운 말 한 문장으로 쓴다.
   극대화·최적화·도모·제고 같은 어려운 말을 쓰지 않는다.
   예: '생산에 필요한 자재를 경쟁력 있는 조건으로 확보해 제조원가와 공급 안정성을 개선한다.'
5. onetKeyword에는 이 업무와 가장 가까운 미국 O*NET 직업명을 영어 1~4단어로 쓴다(예: 'Purchasing Agents').

## 출력 JSON
{"areas":[{"name":"","purpose":"","onetKeyword":""}]}`;

  const toAreas = (out: any) =>
    listOf(out, "areas")
      .map((a, i) => ({
        id: `a${i + 1}`,
        name: clean(a?.name, 40),
        purpose: clean(a?.purpose, 160),
        onetKeyword: clean(a?.onetKeyword, 60).replace(/[^A-Za-z0-9 ,&/-]/g, ""),
      }))
      .filter((a) => a.name)
      .slice(0, 20);

  // 업무 구성은 표 전체의 뼈대라 같은 입력이면 최대한 같게 나오도록 무작위성을 0으로 둔다.
  // 업무가 하나도 안 나오면 입력 문제보다 응답 형식 문제인 경우가 많아 한 번 더 요청한다.
  let areas = toAreas(await askJson(prompt, 0, AREAS_SCHEMA));
  if (!areas.length) areas = toAreas(await askJson(prompt, 0.2, AREAS_SCHEMA));
  if (!areas.length) throw new Error("업무 목록을 만들지 못했습니다. 잠시 후 다시 시도하거나, 직무명이나 KRA를 조금 더 구체적으로 적어 주세요.");

  // 같은 키워드는 한 번만 조회한다. 키가 없거나 조회가 실패해도 표 작성에는 영향이 없다.
  const keywords = Array.from(new Set(areas.map((a) => a.onetKeyword).filter(Boolean)));
  const found = new Map<string, { code: string; title: string } | null>();
  await Promise.all(keywords.map(async (k) => found.set(k, await onetSearch(k))));
  return areas.map((a) => ({ ...a, onet: a.onetKeyword ? found.get(a.onetKeyword) ?? null : null }));
}

// ── O*NET 참고 직업 ─────────────────────────────────────────
// 참고 직업 표시까지만 한다. O*NET은 업무내용의 근거이지 회사 고유 목표나 레벨의 근거가 아니다(기획서 04).
// 호출 방식은 케이프라임 ATS 리포트 워크플로(n8n)에서 쓰던 O*NET Web Services v2 검색과 같다.
async function onetSearch(keyword: string): Promise<{ code: string; title: string } | null> {
  const key = process.env.ONET_API_KEY;
  if (!key || !keyword) return null;
  try {
    const url = `https://api-v2.onetcenter.org/online/search?keyword=${encodeURIComponent(keyword)}&end=1`;
    const r = await fetch(url, {
      headers: { "X-API-Key": key, Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return null;
    const d = await r.json();
    const o = d?.occupation?.[0];
    return o?.code && o?.title ? { code: String(o.code), title: String(o.title) } : null;
  } catch {
    return null;
  }
}

// ── 2단계: 업무별 L1~L10 문장 ───────────────────────────────
//
// 출력은 기획서 03의 세 가지다: 성과책임(쉬운 단문), 의미(괄호 안 설명), 충족요건(그 레벨에서 추가로 확보돼야 할 결과).

export type LevelsInput = {
  jobName: string;
  industry: string;
  area: Pick<JobArea, "name" | "purpose">;
  otherAreas: string[];
};

// 레벨 문장에 쓰는 모델.
// 2026-11-26 12레벨 비교: gemini-3.5-flash 는 교정 단계를 거쳐도 비단어·비문이 약 20%였고, gemini-3.1-pro-preview 는 0건이었다.
// 환경변수로 바꿀 수 있다(예: 단가·속도 때문에 Flash 로 되돌릴 때).
const LEVELS_MODEL = process.env.JOB_LEVELS_MODEL || "gemini-3.1-pro-preview";
// 업무 하나가 요청 하나이고 요청당 60초 제한이 있다.
// 시간이 이만큼 지났으면 고쳐 쓰기를 건너뛰고 남은 문제는 화면에 '확인 필요'로 보여 준다.
// 고쳐 쓰기는 문제 있는 레벨만 다시 받으므로 처음 작성보다 짧게 걸린다.
const FIX_IF_UNDER_MS = 30_000;

// 길이 기준은 고객 샘플 70문장에 맞춘다: 본문 평균 29자(최대 40), 의미 평균 38자(최대 69), 충족요건 평균 12자(최대 16).
// 충족요건은 기획서 03이 '비교기준 또는 확인 조건을 포함'하라고 해서 샘플보다 조금 길게(20자 안팎) 둔다.
const MAX_BODY = 50;
const MAX_MEANING = 50;
const MAX_CONDITION = 25;
// 쉬운 말을 요구하면 '훌륭한·넉넉한·씀씀이'처럼 업무 문서에 맞지 않는 말로 흐르는 경우가 있었다(2026-12-02 첫 생성 50문장).
const CASUAL = /(훌륭한|평화로운|넉넉한|씀씀이|튼튼한|멋진|좋은 분위기|헷갈림|엉뚱한|즐겁게|시간을 번|뽑기|데려온|거른다|걸러낸|진짜|짠다|짜서)/;

// 기획서 03 '금지: 제고·완전성·가시성 등 어려운 표현의 남용'. 고객 샘플 70문장은 '줄인다·높인다·갖춘다·지킨다·기여한다'처럼 쉬운 동사로 끝난다.
const HARD_ENDING = /(제고|향상|증대|상향|감소|절감|극대화|최적화|효율화|고도화|강화|확충)(한다|시킨다|된다)\.$/;
const HARD_WORDS = /(제고|완전성|가시성|정합성|적시성|실효성|고도화|최적화|내재화|극대화|효율화|체계화)/;
// '더 잘 관리한다' 같은 막연한 말. L1·L2는 업무 행동 중심 문장을 허용한다(기획서 03).
const VAGUE_END = /(관리|강화|운영|지원)한다\.$/;
// 두 결과를 잇는 복문 (예: '~을 보장하고 ~을 충원한다')
// '정확하고 유용하게'처럼 꾸미는 말을 잇거나, '~하고 ~하는 데 기여한다'처럼 한 결과 안의 절은 복문으로 보지 않는다.
const COMPOUND = /(하고|하며|시키고|하면서)\s/;
const ADVERB_PAIR = /(하고|하며)\s+\S+게\s/g;
const isCompound = (body: string) =>
  (body.match(/다\./g) || []).length > 1 ||
  (!/데\s?기여한다\.$/.test(body) && COMPOUND.test(body.replace(ADVERB_PAIR, " ")));
const NUMBER_TARGET = /\d+(\.\d+)?\s*(%|퍼센트|건|일|시간|회|원|배|점)/;

// 아래는 독립 검수(2026-12-02, 생성 140문장)에서 반복 지적된 문제들이다.
// 초보 직장인에게 어려운 말. 본문과 충족요건에서는 쓰지 않는다(의미에서는 풀어 쓸 수 있다).
const HARD_PLAIN = /(이해충돌|리스크|선제적|최소화|수용성|연속성|온보딩|종전|타결|상생|재원|시나리오|포인트|인적 생산성|인당|도모|유동성|경색|원가율|관대화|인재 풀|순절감|전적|조업|적재적소|적시 적소|전사)/;
// 겹말·구어
const REDUNDANT = /(기존에 없던 새로|주요 핵심|누락 없이 꼼꼼|빠짐없이 꼼꼼|전사 모든|제대로|더해준다|더해 준다)/;
// 입력에 없을 수 있는 회사 현황 판단
const ASSUMED_STATE = /(낡은|단절되었던|단절된|단절을|묵은|뒤처진|만성적)/;
// L4는 결과를 받는 사람의 효과로 쓴다. '제공한다'로 끝나면 담당자의 행동에 그친다.
const PROVIDER_END = /(제공한다|준다|전달한다)\.$/;
// L6는 받는 사람이 얻는 새로운 도움으로 쓴다. 담당자가 내놓는 산출물로 끝내지 않는다.
const OUTPUT_END = /(알려준다|알려 준다|알린다|제시한다|마련한다|제공한다|준다|더한다|만든다)\.$/;
// L7은 결과다. 연동·도입·구축 같은 수단을 본문 핵심으로 쓰지 않는다.
const MEANS_L7 = /(연동|실시간|도입한다|도입해|구축한다|구축해|분석을 이룬다)/;
// L8은 결과를 넓히는 것이다. 방식·기준·제도를 넓히거나 정착시키는 것은 수단의 확산이다(기획서 02: 명문화·제도화는 확산 수단).
const MEANS_L8 = /(방식|기준|제도|체계|문화|절차|규정)[을를와과]?[^.]*(정착|넓힌|넓혀|확산|적용)/;
const UNOBSERVABLE = /(활발한|원활한|적절한|제대로 된|체감|긍정적)/;
// L7은 실제로 이룬 결과다. 찾아내거나 알게 되는 데 그치면 L6(새로운 정보)와 구별되지 않는다.
const INFO_END_L7 = /(찾아낸다|밝혀낸다|파악한다|알게 한다|알 수 있게 한다|발굴한다)\.$/;
// 인접 레벨에서 같은 문제를 두고 '줄인다(L5)·막는다(L6)·해결한다(L7)'만 바꾸면 구별되지 않는다.
const CORE_NOUNS = ["갈등", "분쟁", "불만", "이탈", "퇴사", "오류", "원인", "대립", "마찰", "혼선"];

// 레벨별로 꼭 드러나야 하는 말. 기획서 정의와 고객 샘플 70문장(7개 업무)에서 공통으로 쓰인 표현이다.
const LEVEL_SIGNAL: Record<number, { test: RegExp; where: "body" | "both"; message: string }> = {
  2: { test: /(빠짐없|누락|빠뜨리|모두 갖|꼼꼼)/, where: "both", message: "필요한 자료·절차를 빠짐없이 갖추는 책임이 드러나지 않습니다" },
  3: { test: /(정해진|기준|일정|기한|규정|조건|법|계약|절차|납기|마감)/, where: "body", message: "정해진 기준·일정을 지키는 책임이 드러나지 않습니다" },
  5: { test: /(줄인|줄여|낮추|낮춘|감소|기존보다|단축)/, where: "both", message: "기존보다 줄이는(개선하는) 결과가 드러나지 않습니다" },
  8: { test: /(전반|전 부서|여러|넓히|넓혀|넓힌|확산|모든 |전체)/, where: "both", message: "좋은 결과를 관련 범위 전반으로 넓히는 책임이 드러나지 않습니다" },
  9: { test: /높은[^.]*목표|목표[^.]*높은/, where: "both", message: "사전에 합의한 '높은 목표' 달성이 드러나지 않습니다" },
  10: { test: /(기여|뒷받침)/, where: "body", message: "회사의 핵심 목표에 '기여'하는 책임으로 쓰지 않았습니다" },
};

// 의미가 본문을 거의 그대로 되풀이하는지: 의미 글자쌍의 70% 이상이 본문에 있으면 되풀이로 본다.
function repeatsBody(body: string, meaning: string): boolean {
  const pairs = (t: string) => {
    const c = t.replace(/[\s.,·]/g, "");
    const out: string[] = [];
    for (let i = 0; i < c.length - 1; i++) out.push(c.slice(i, i + 2));
    return out;
  };
  const m = pairs(meaning);
  if (m.length < 4) return false;
  const b = new Set(pairs(body));
  return m.filter((x) => b.has(x)).length / m.length >= 0.7;
}

export function checkSentences(list: LevelSentence[]): string[] {
  const issues: string[] = [];
  const seen = new Map<string, number>();
  const stems = new Map<string, number>();
  for (let L = 1; L <= MAX_LEVEL; L++) {
    const s = list.find((x) => x.level === L);
    if (!s || !s.accountability) { issues.push(`L${L} 문장이 빠졌습니다`); continue; }
    const body = s.accountability;
    const both = `${body} ${s.meaning}`;
    if (!s.meaning) issues.push(`L${L} '의미'가 빠졌습니다`);
    if (!s.condition) issues.push(`L${L} '충족요건'이 빠졌습니다`);
    if (!/다\.$/.test(body)) issues.push(`L${L} 성과책임이 '~한다.'로 끝나는 문장이 아닙니다`);
    if (HARD_ENDING.test(body)) issues.push(`L${L} 성과책임을 어려운 한자어 술어로 끝냈습니다. '높인다·줄인다·늘린다'처럼 쉬운 동사로 쓰십시오`);
    else if (L >= 3 && VAGUE_END.test(body)) issues.push(`L${L} 성과책임이 '관리한다·운영한다' 같은 막연한 업무행위로 끝납니다`);
    const hard = body.match(HARD_WORDS);
    if (hard && !HARD_ENDING.test(body)) issues.push(`L${L} 성과책임에 어려운 말('${hard[1]}')이 있습니다`);
    // '(ERP)'처럼 짧은 영문 약어를 단 괄호는 허용한다.
    if (/[()]/.test(body.replace(/\([A-Za-z0-9&\s]{1,8}\)/g, ""))) issues.push(`L${L} 성과책임에 괄호가 있습니다(설명은 의미에 씁니다)`);
    if (isCompound(body)) issues.push(`L${L} 성과책임이 한 문장·한 가지 핵심 결과가 아닙니다(복문)`);
    if (body.length > MAX_BODY) issues.push(`L${L} 성과책임이 ${MAX_BODY}자를 넘습니다`);
    if (NUMBER_TARGET.test(body)) issues.push(`L${L} 성과책임에 근거 없는 숫자 목표가 있습니다`);
    if (/[a-z]{3,}/.test(both)) issues.push(`L${L} 영어 단어가 섞였습니다`);
    const casual = both.match(CASUAL);
    if (casual) issues.push(`L${L} 업무 문서에 어색한 말('${casual[1]}')이 있습니다`);
    const hardPlain = `${body} ${s.condition}`.match(HARD_PLAIN);
    if (hardPlain) issues.push(`L${L} 어려운 말('${hardPlain[1]}')이 있습니다. 쉬운 말로 바꾸거나 의미에서 풀어 쓰십시오`);
    const redundant = both.match(REDUNDANT);
    if (redundant) issues.push(`L${L} 겹말·구어('${redundant[1]}')가 있습니다`);
    const assumed = both.match(ASSUMED_STATE);
    if (assumed) issues.push(`L${L} 입력에 없는 회사 현황('${assumed[1]}')을 전제했습니다`);
    if (/모든 |전사 모든/.test(body)) issues.push(`L${L} '모든'은 과장입니다. '관련·주요 ~ 전반'으로 쓰십시오`);
    if (L === 4 && (PROVIDER_END.test(body) || /제공$/.test(s.condition))) issues.push(`L4 담당자가 '제공'하는 데 그쳤습니다. 결과를 받는 사람이 얻는 효과로 쓰십시오`);
    if (L === 6 && OUTPUT_END.test(body)) issues.push(`L6 담당자가 내놓는 산출물('알려준다·제시한다·마련한다')로 끝났습니다. 받는 사람이 '~할 수 있게 한다'처럼 얻는 도움으로 쓰십시오`);
    if (L === 7 && MEANS_L7.test(body)) issues.push(`L7 연동·도입·구축 같은 수단을 성과로 썼습니다. 전에는 어려웠던 결과를 쓰십시오`);
    if (L === 7 && INFO_END_L7.test(body)) issues.push(`L7 찾아내거나 알게 되는 데 그쳤습니다(L6의 새로운 정보와 같음). 실제로 이룬 결과를 쓰십시오`);
    if (L === 4 && /(오류 없이|착오|누락 없이|정확하게 받)/.test(both)) issues.push(`L4에 오류·누락 없음(L2·L3·L5의 책임)을 썼습니다. 받는 사람이 얻는 효과로 쓰십시오`);
    if (L === 9 && /높은 목표 수준까지 (낮춘|줄인)/.test(body)) issues.push(`L9 '높은 목표 수준까지 낮춘다'는 모순처럼 읽힙니다. '높은 절감 목표 수준까지 낮춘다'처럼 쓰십시오`);
    if (L === 6 && /^기존에 없던/.test(s.condition)) issues.push(`L6 충족요건을 습관처럼 '기존에 없던'으로 시작했습니다. 확인할 결과를 바로 쓰십시오`);
    const prev = list.find((o) => o.level === L - 1);
    const shared = prev ? CORE_NOUNS.find((n) => body.includes(n) && prev.accountability.includes(n)) : undefined;
    if (shared && L >= 5 && L <= 8) issues.push(`L${L} 성과책임이 L${L - 1}와 같은 문제('${shared}')를 다뤄 두 레벨이 구별되지 않습니다`);
    if (L === 8 && MEANS_L8.test(body)) issues.push(`L8 방식·기준·제도를 넓히는 수단을 성과로 썼습니다. '[관련 범위] 전반의 [결과]를 높인다·줄인다'로 쓰십시오`);
    if (UNOBSERVABLE.test(s.condition)) issues.push(`L${L} 충족요건이 확인하기 어려운 말('활발한·원활한·적절한')로 되어 있습니다`);
    // 의미·충족요건 길이는 기준보다 여유를 두고 확인한다. 조금 긴 것까지 다시 쓰게 하면 요청 시간만 늘어난다.
    if (s.meaning.length > MAX_MEANING + 25) issues.push(`L${L} '의미'가 너무 깁니다`);
    if (s.meaning && repeatsBody(body, s.meaning)) issues.push(`L${L} '의미'가 성과책임 본문을 되풀이합니다`);
    if (s.condition.length > MAX_CONDITION + 10) issues.push(`L${L} '충족요건'이 너무 깁니다(${MAX_CONDITION}자 안팎)`);
    if (/다\.?$/.test(s.condition)) issues.push(`L${L} '충족요건'은 문장이 아니라 확인할 결과 상태(명사구)로 씁니다`);
    const sig = LEVEL_SIGNAL[L];
    if (sig && !sig.test.test(sig.where === "body" ? body : both)) issues.push(`L${L} ${sig.message}`);
    const tail = body.replace(/\.$/, "").split(/\s+/).slice(-2).join(" ");
    const sameTail = list.find((o) => o.level < L && L - o.level <= 2 && o.accountability.replace(/\.$/, "").split(/\s+/).slice(-2).join(" ") === tail);
    if (sameTail && /[을를]\s/.test(tail)) issues.push(`L${L} 성과책임 끝('${tail}')이 L${sameTail.level}와 같아 두 레벨이 구별되지 않습니다`);
    const key = body.replace(/\s/g, "");
    const stem = key.replace(/[가-힣]+다\.$/, "");
    if (seen.has(key)) issues.push(`L${L} 성과책임이 L${seen.get(key)}와 같습니다`);
    else if (stem.length > 6 && stems.has(stem)) issues.push(`L${L} 성과책임이 L${stems.get(stem)}와 술어만 다릅니다`);
    seen.set(key, L);
    stems.set(stem, L);
  }
  return issues;
}

function normalize(raw: any): LevelSentence[] {
  const arr: any[] = listOf(raw, "levels");
  const byLevel = new Map<number, LevelSentence>();
  const withPeriod = (t: string) => (t && !/[.。]$/.test(t) ? `${t}.` : t);
  for (const x of arr) {
    const level = Math.round(Number(x?.level));
    if (!(level >= 1 && level <= MAX_LEVEL) || byLevel.has(level)) continue;
    // 본문에 의미를 붙여 보낸 경우 떼어 낸다.
    let accountability = clean(x?.accountability, 200);
    let meaning = clean(x?.meaning, 300);
    const inBody = accountability.match(/\s*\(\s*의미\s*[:：]\s*(.*?)\)?\s*$/);
    if (inBody) {
      accountability = accountability.slice(0, inBody.index).trim();
      if (!meaning) meaning = inBody[1].trim();
    }
    meaning = meaning.replace(/^\(?\s*의미\s*[:：]\s*/, "").replace(/^\(/, "").replace(/\)\s*\.?$/, "").trim();
    const condition = clean(x?.condition, 120)
      .replace(/^(레벨\s*)?충족\s?요건\s*[:：]\s*/, "")
      .replace(/[.。]$/, "")
      .trim();
    byLevel.set(level, { level, accountability: withPeriod(accountability), meaning: withPeriod(meaning), condition });
  }
  return Array.from(byLevel.values()).sort((a, b) => a.level - b.level);
}

function exampleBlock(): string {
  return EXAMPLES.map(
    (e) =>
      `[${e.area}] 업무 목적: ${e.purpose}\n` +
      [...e.rows].reverse().map((r) => `L${r.level} | ${r.accountability} | ${r.meaning} | ${r.condition}`).join("\n"),
  ).join("\n\n");
}

export function levelsPrompt(input: LevelsInput): string {
  return `당신은 HRCoach 10레벨 성과책임 기준을 따르는 직무설계 전문가입니다.
한 업무의 성과책임 후보를 L1부터 L10까지 레벨마다 정확히 1개씩 작성하세요.
후보는 이 업무가 책임질 수 있는 결과의 범위이며, 개인의 능력·직급·경력·실적을 판단하지 않습니다.
레벨은 일을 얼마나 어렵게 하는지가 아니라, 어디까지의 성과와 가치를 책임지는지로 구분합니다. 높은 레벨은 더 어려운 행동이 아니라 추가로 책임져야 할 결과입니다.

## 대상
- 직무명: ${input.jobName}
- 산업·회사 특성: ${input.industry || "(입력 없음)"}
- 업무: ${input.area.name}
- 업무 목적: ${input.area.purpose || "(입력 없음)"}
- 같은 직무의 다른 업무(이 업무와 겹치는 결과를 쓰지 말 것): ${input.otherAreas.join(", ") || "(없음)"}

## 공통 10레벨 기준 (L | 레벨 이름 | 공통 정의 | 추가 충족요건 | 바로 아래 레벨과 구분하는 질문)
${LEVEL_TABLE}
레벨군: ${GROUPS}.

## 예시 (L | 성과책임 | 의미 | 충족요건)
다른 업무의 예시다. 쉬운 말투, 길이, 레벨 사이의 차이를 참고하되, 예시의 업무 용어와 문장을 그대로 가져오지 않는다.
${exampleBlock()}

## 작성 규칙
1. accountability(성과책임)는 초보 직장인도 바로 이해하는 쉬운 단문 한 문장이다. 한 가지 핵심 결과만 쓰고, 예시처럼 40자 안팎으로 짧게 쓴다.
   - 쉬운 동사로 끝낸다(예: 줄인다, 높인다, 낮춘다, 늘린다, 지킨다, 갖춘다, 이룬다, ~하게 한다, 막는다, 돕는다, 기여한다).
   - '제고한다·향상한다·증대한다·감소시킨다·절감한다' 같은 한자어 술어와 '완전성·가시성·정합성·적시성·실효성·고도화·최적화·내재화' 같은 어려운 말을 쓰지 않는다.
   - '~하고·~하며'로 두 결과를 잇지 않는다. 괄호를 쓰지 않는다.
   - 자동화·보고·시스템 도입·제도 수립 같은 수단 자체를 성과로 쓰지 않는다. 수단은 의미에 쓴다.
   - '더 잘 관리한다'처럼 막연한 말, '관리한다·운영한다·강화한다'로 끝나는 말을 쓰지 않는다. L1·L2만 기본 업무 수행·누락 방지처럼 업무 행동 중심으로 쓸 수 있다.
   - 쉬운 말이되 업무 문서의 말로 쓴다. '훌륭한·평화로운·넉넉한·튼튼한·씀씀이·제대로'처럼 감상적이거나 구어적인 말을 쓰지 않는다.
   - 어려운 말은 쉬운 말로 바꾼다: 리스크→위험, 선제적→미리, 극대화→크게 높임, 최소화→줄임, 이해충돌→의견 대립, 종전→기존, 사업 연속성→사업이 멈추지 않음.
     온보딩·수용성 같은 말은 본문에 쓰지 않고, 꼭 필요하면 의미에서 풀어 쓴다.
   - 겹말을 쓰지 않는다(예: '기존에 없던 새로운', '주요 핵심', '누락 없이 꼼꼼히', '전사 모든'). '모든' 대신 '관련·주요 ~ 전반', '전사' 대신 '회사 전체·전 부서'로 쓴다.
   - '시간을 번다·뽑는다·데려온다·거른다·짠다·진짜' 같은 구어를 쓰지 않는다. 유동성·자금 경색·원가율·관대화·인재 풀·적재적소 같은 말은 본문에 쓰지 않고 의미에서 풀어 쓴다.
   - 말의 짝을 맞춘다: '~을 이룬다'는 목표·결과에만 쓰고 '건전성을 이룬다', '추적을 이룬다'처럼 쓰지 않는다. 사람은 '공급'하지 않고 '배치·충원'한다. 지표는 '지표 목표를 달성한다'로 쓴다.
2. meaning(의미)은 화면에서 괄호 안에 들어갈 설명이다. 이 업무에서 무엇을, 어떤 방법으로 해서, 어떤 효과를 얻는지 쉬운 말 한 문장으로 쓴다.
   예시처럼 짧게(40자 안팎, 길어도 ${MAX_MEANING}자) 쓴다. 본문의 결과를 구체적으로 풀어 쓰되, 본문을 되풀이하거나 공통 정의를 옮겨 적지 않는다.
   본문과 다른 결과로 바꾸거나, 본문에 없는 다른 결과·상위 레벨의 책임을 덧붙이지 않는다.
   전문용어가 꼭 필요하면 여기서 풀어 쓴다. '의미:'나 괄호는 붙이지 않는다.
3. condition(충족요건)은 이 레벨에서 바로 아래 레벨보다 추가로 확보돼야 할 결과를, 확인할 수 있는 상태의 짧은 명사구로 쓴다.
   예시처럼 짧게(20자 안팎, 길어도 ${MAX_CONDITION}자) 쓰고 '~다.'로 끝내지 않는다. 어떤 상태면 충족인지가 드러나게 쓴다(예: '같은 품질·납기 조건에서 구매·물류비 실제 절감').
   공통 정의의 말('한계를 넘는 ~ 실현', '전반에 정착', '기존에 없던')을 습관처럼 붙이지 말고 이 업무에서 확인할 결과를 쓴다.
   '제공', '체감', '활발한·원활한·적절한·긍정적'처럼 확인하기 어려운 말로 끝내지 않는다. L5는 무엇과 비교하는지(예: 이전 같은 기간 대비)를 쓴다.
4. 레벨마다 공통 정의를 지킨다.
   - L1 맡은 기본 업무가 이루어짐, L2 필요한 자료·절차를 빠짐없이 갖춤, L3 정해진 기준·일정·조건을 지킴.
   - L4는 결과를 받는 사람(현업·직원·경영진·고객)이 필요한 효과를 실제로 얻는 것이다. '~을 제공한다'처럼 담당자의 행동으로 끝내지 말고,
     '현업이 ~을 믿고 쓰게 한다', '직원이 ~을 보장받게 한다'처럼 받는 사람의 결과로 쓴다. 법·기준 준수(L3), 오류·누락 없음(L2·L3), 예방(L6)을 L4에 쓰지 않는다.
     지원 업무는 다른 사람이 결정·실행하는 결과를 단정하지 말고 '~로 이어지도록 돕는다'로 쓴다(예: '경영진의 지시가 의도한 업무결과로 이어지도록 돕는다').
     L1~L3의 기본 업무는 업무 이름에 담긴 일 그대로다(예: '구축 및 고도화'면 구축 작업, '원가관리'면 원가 계산). 다른 일로 바꾸지 않는다.
   - L5는 같은 결과를 기존보다 좋게 하는 것(오류·지연·비용·재작업을 줄임)이다.
   - L6는 결과를 받는 사람이 기존에 없던 별도의 도움을 얻는 것이다. 새로운 정보(원인·현황을 알 수 있게 됨), 편의(쉽게 확인·이용), 사전 예방, 대체 수단 중
     이 업무의 목적에 가장 맞는 것을 고른다. 사전 예방은 업무 목적이 고장·사고·분쟁·공급 차질을 막는 일일 때만 고르고,
     그 밖에는 새로운 정보(예: '재무정보로 이익 감소의 원인을 밝혀낸다')나 편의(예: '자재 사용량과 재고현황을 쉽게 확인할 수 있게 한다')를 먼저 고른다.
     '~가 ~할 수 있게 한다'처럼 받는 사람 기준으로 쓰고,
     '알려준다·제시한다·마련한다·제공한다'처럼 담당자가 내놓는 산출물로 끝내지 않는다. L5의 감소를 되풀이하지 않는다.
   - L7은 기존 방식으로는 어려웠던 결과를 실제로 이루는 것이다. 본문에는 전에는 불가능했던 결과를 쓰고, 연동·실시간·도입·구축·제도 같은 수단은 의미에 쓴다.
     찾아내거나 알게 되는 데 그치면 L6이므로, 찾아낸 것으로 실제로 낮추거나 가능하게 된 결과를 쓴다(예: '이전에는 어려웠던 공정 추적과 제품별 원가계산이 가능하게 한다').
     L6와 같은 동사(찾아낸다·막는다)를 쓰지 않는다. '기존 ~로는 어려웠던'이라는 머리말을 모든 업무에 습관처럼 붙이지 말고, 의미에서 무엇이 한계였는지를 구체적으로 쓴다.
   - L5·L6·L7은 서로 다른 결과를 다룬다. 같은 문제(갈등·분쟁·불만·오류 등)를 L5에서 줄이고 L6에서 막고 L7에서 해결하는 식으로 동사만 바꾸지 않는다.
   - L8은 L5~L7에서 얻은 좋은 결과가 관련 업무·부서·품목 전반에서 나타나게 하는 것이다. '[관련·주요 범위] 전반의 [결과]를 높인다·줄인다'로 쓴다
     (예: '주요 자재 전반의 구매성과를 높인다'). 방식·기준·제도·체계·문화를 넓히거나 정착시키는 것을 성과로 쓰지 않는다(그것은 수단이다).
     범위는 이 업무에 맞는 단위로 쓴다(예: 제품, 공정, 품목, 서비스, 과제, 직무, 사업장). '주요 부서'를 습관처럼 쓰지 않는다.
   - L9는 사전에 합의한 높은 핵심목표를 달성하는 것이다('높은 목표'로 쓰고 숫자는 쓰지 않는다). 의미는 '사전에 합의한 높은 ~ 목표를 달성한다'처럼 짧게 쓴다.
     줄여야 하는 지표는 '높은 절감 목표 수준까지 낮춘다'처럼 쓴다('높은 목표 수준까지 낮춘다'는 모순처럼 읽힌다). 여러 기능이 함께 만드는 전체 지표(회사 전체 퇴직률 등)는 이 업무의 몫으로 좁힌다.
   - L10은 이 업무의 궁극적 목적이 회사의 핵심 목표(성장, 수익성, 경쟁력, 사업 안정 등)에 기여하는 것이다('~에 기여한다'). 이 업무가 직접 책임지지 않는 회사 결과를 단정하지 않는다.
     다른 업무에도 그대로 쓸 수 있는 문장이 되지 않게, 이 업무가 무엇으로 기여하는지를 본문에 담는다(예: '원가정보와 개선성과로 회사의 수익성을 높이는 데 기여한다').
   - 인접 레벨끼리 '아래 레벨은 충족하지만 위 레벨은 충족하지 못하는 경우'를 설명할 수 있게 쓴다.
5. 권한·경력·관리자 직급만으로 상위 레벨을 만들지 않는다. 다른 부서의 결과는 이 업무의 구체적인 기여로 한정한다.
   회사 현황·목표·실적·수치를 지어내지 않는다. 입력에 없는 조직·현황 판단('낡은 규정', '단절된 부서', '만성적인 불균형', '노사 대립')을 전제하지 않는다. 법규·안전·윤리 준수는 모든 레벨의 공통 전제다.
6. 업무명만 바꾼 공통문장, 술어만 바꾼 문장, 인접 레벨과 같은 결과의 반복을 쓰지 않는다. 서로 다른 레벨에 같은 '목적어+동사'(예: '분쟁을 막는다')를 쓰지 않는다.
7. 사전에 없는 말·오타·비문 없이 바른 한국어로 쓴다. 입력에 없는 전제(예: 해외 사업, 글로벌)를 지어내지 않는다.

## 출력 JSON
{"levels":[{"level":1,"accountability":"","meaning":"","condition":""}]}`;
}

// 점검에서 걸린 레벨만 다시 받는다. 전체를 다시 쓰면 요청 시간이 두 배가 되고, 멀쩡한 레벨까지 바뀐다(기획서 04: 실패 부분 보완 → 재검증).
export function fixPrompt(basePrompt: string, list: LevelSentence[], issues: string[]): string {
  const levels = Array.from(new Set(issues.map((s) => Number(s.match(/^L(\d+)/)?.[1])).filter(Boolean))).sort((a, b) => a - b);
  const rows = list.map((s) => `L${s.level} | ${s.accountability} | ${s.meaning} | ${s.condition}`).join("\n");
  return `${basePrompt}

## 직전 결과 (L | 성과책임 | 의미 | 충족요건)
${rows}

## 고칠 점
${issues.map((s) => `- ${s}`).join("\n")}

위 문제가 있는 레벨(${levels.map((l) => `L${l}`).join(", ")})만 고쳐서 출력하라. 빠진 레벨은 새로 쓴다.
다른 레벨은 출력하지 않는다. 고친 문장이 위아래 레벨과 겹치지 않게 한다.`;
}

export async function generateAreaLevels(
  input: LevelsInput,
): Promise<{ sentences: LevelSentence[]; warnings: string[] }> {
  const basePrompt = levelsPrompt(input);
  const started = Date.now();

  let sentences = normalize(await askJson(basePrompt, 0.4, LEVELS_SCHEMA, LEVELS_MODEL));
  let issues = checkSentences(sentences);

  // 문제가 있으면 그 레벨만 한 번 고쳐 쓰게 한다. 레벨별로, 고친 쪽이 문제가 늘지 않을 때만 받아들인다.
  if (issues.length && Date.now() - started < FIX_IF_UNDER_MS) {
    try {
      const fixed = normalize(await askJson(fixPrompt(basePrompt, sentences, issues), 0.3, LEVELS_SCHEMA, LEVELS_MODEL));
      const issuesAt = (l: LevelSentence[], L: number) => checkSentences(l).filter((x) => x.startsWith(`L${L} `)).length;
      for (const f of fixed) {
        if (!f.accountability) continue;
        const i = sentences.findIndex((s) => s.level === f.level);
        const trial = i < 0
          ? [...sentences, f].sort((a, b) => a.level - b.level)
          : sentences.map((s, k) => (k === i ? f : s));
        if (i < 0 || issuesAt(trial, f.level) <= issuesAt(sentences, f.level)) sentences = trial;
      }
      issues = checkSentences(sentences);
    } catch {
      // 고쳐 쓰기 실패는 첫 결과로 진행한다.
    }
  }
  return { sentences, warnings: issues };
}
