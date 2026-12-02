// 10레벨 표 엑셀 내보내기 (브라우저에서 생성).
//
// 배치는 기존 18·12레벨 엑셀과 같다: 1~3행 제목·요약·주의문, 4행 머리글, 5행 O*NET, 그 아래 L10→L1.
//   칸 안에는 '성과책임' 줄 아래에 '(의미: …)', 그 아래에 '충족요건: …'을 둔다(고객 개편기획서 2026-12-02).
// exceljs 는 1MB가 넘어 처음 화면 번들에 넣지 않고, 내려받기를 누를 때만 불러온다.
// 서식은 문서 규칙대로 검은 글씨와 회색 음영만 쓴다.

import { LEVELS, conditionText, meaningText, type JobArea, type LevelSentence } from "@/lib/job-levels/levels";

export type ExportData = {
  jobName: string;
  industry: string;
  kraText: string;
  areas: JobArea[];
  sentences: Record<string, LevelSentence[]>;
};

const FONT = { name: "맑은 고딕", size: 10 };
const BORDER = { style: "thin" as const, color: { argb: "FFBFBFBF" } };
const BOX = { top: BORDER, left: BORDER, bottom: BORDER, right: BORDER };
const GRAY = { type: "pattern" as const, pattern: "solid" as const, fgColor: { argb: "FFF2F2F2" } };

// 엑셀은 줄바꿈된 셀의 행 높이를 열 때 다시 계산하지 않으므로 글자 수로 어림해 넣는다.
// 한글은 열 너비 1당 약 0.5자라 너비 40 칸에 20자 안팎이 한 줄에 들어간다.
function rowHeight(texts: string[], colWidth: number): number {
  const perLine = Math.max(8, Math.floor(colWidth / 1.9));
  const linesOf = (t: string) =>
    (t || "").split("\n").reduce((n, part) => n + Math.max(1, Math.ceil(part.length / perLine)), 0);
  const lines = Math.max(1, ...texts.map(linesOf));
  return Math.max(30, lines * 14 + 8);
}

function safeFileName(s: string) {
  return s.replace(/[\\/:*?"<>|]/g, "_").trim() || "직무";
}

export async function downloadLevelTable(d: ExportData) {
  const ExcelJS = (await import("exceljs")).default;
  const wb = new ExcelJS.Workbook();
  wb.creator = "HRcoach";

  const areas = d.areas;
  const AREA_W = 40;
  const lastCol = 3 + areas.length;
  const count = areas.reduce((n, a) => n + (d.sentences[a.id] || []).length, 0);

  // ── 시트 1: 10레벨 성과책임 ──
  const ws = wb.addWorksheet("10레벨_성과책임", {
    views: [{ state: "frozen", xSplit: 3, ySplit: 5 }],
  });
  ws.columns = [
    { width: 14 }, { width: 20 }, { width: 5 },
    ...areas.map(() => ({ width: AREA_W })),
  ];

  const banner = (row: number, text: string, bold = false, size = 10) => {
    ws.mergeCells(row, 1, row, lastCol);
    const c = ws.getCell(row, 1);
    c.value = text;
    c.font = { ...FONT, size, bold };
    c.alignment = { vertical: "middle", horizontal: "left", wrapText: true };
  };
  banner(1, `${d.jobName} | 10레벨 성과책임`, true, 13);
  banner(
    2,
    `${d.industry ? `${d.industry} • ` : ""}${areas.length}개 성과영역 / ${count}개 레벨별 문장 • 성과책임. (의미: …) / 충족요건`,
  );
  banner(3, "레벨별 문장은 책임 수준을 비교하기 위한 후보이며, 실제 달성 여부나 개인의 수준을 나타내지 않습니다.");
  ws.getRow(1).height = 24;
  ws.getRow(3).height = 30;

  const head = ws.getRow(4);
  ["레벨군", "레벨 기준", "L", ...areas.map((a) => a.name)].forEach((t, i) => {
    const c = head.getCell(i + 1);
    c.value = t;
    c.font = { ...FONT, bold: true };
    c.fill = GRAY;
    c.border = BOX;
    c.alignment = { vertical: "middle", horizontal: i === 2 ? "center" : "left", wrapText: true };
  });
  head.height = 32;

  const onetRow = ws.getRow(5);
  ws.mergeCells(5, 1, 5, 3);
  onetRow.getCell(1).value = "O*NET 참고 직업";
  areas.forEach((a, i) => {
    onetRow.getCell(4 + i).value = a.onet ? `${a.onet.code} ${a.onet.title}` : "";
  });
  for (let col = 1; col <= lastCol; col++) {
    const c = onetRow.getCell(col);
    c.font = { ...FONT, size: 9, color: { argb: "FF595959" } };
    c.fill = GRAY;
    c.border = BOX;
    c.alignment = { vertical: "middle", horizontal: "left", wrapText: true };
  }
  onetRow.height = 28;

  [...LEVELS].reverse().forEach((lv, idx) => {
    const row = ws.getRow(6 + idx);
    const texts: string[] = [];
    row.getCell(1).value = lv.group;
    row.getCell(2).value = lv.name;
    row.getCell(3).value = lv.level;
    areas.forEach((a, i) => {
      const s = (d.sentences[a.id] || []).find((x) => x.level === lv.level);
      const text = s ? [s.accountability, meaningText(s.meaning), conditionText(s.condition || "")].filter(Boolean).join("\n") : "";
      row.getCell(4 + i).value = text;
      texts.push(text);
    });
    for (let col = 1; col <= lastCol; col++) {
      const c = row.getCell(col);
      c.font = col <= 3 ? { ...FONT, bold: col === 3 } : FONT;
      c.border = BOX;
      if (col <= 3) c.fill = GRAY;
      c.alignment = { vertical: "top", horizontal: col === 3 ? "center" : "left", wrapText: true };
    }
    row.height = rowHeight(texts, AREA_W);
  });

  // ── 시트 2: 성과영역 ──
  const wa = wb.addWorksheet("성과영역");
  wa.columns = [
    { header: "번호", width: 6 },
    { header: "성과영역", width: 26 },
    { header: "업무 목적", width: 60 },
    { header: "O*NET 참고 직업", width: 36 },
  ];
  areas.forEach((a, i) =>
    wa.addRow([i + 1, a.name, a.purpose, a.onet ? `${a.onet.code} ${a.onet.title}` : ""]),
  );
  wa.eachRow((row, n) => {
    row.eachCell((c) => {
      c.font = { ...FONT, bold: n === 1 };
      c.border = BOX;
      if (n === 1) c.fill = GRAY;
      c.alignment = { vertical: "top", wrapText: true };
    });
  });

  // ── 시트 3: 10레벨 공통 기준 (기획서 02·03) ──
  const wl = wb.addWorksheet("10레벨_기준");
  wl.columns = [
    { header: "L", width: 5 },
    { header: "레벨군", width: 16 },
    { header: "레벨 이름", width: 18 },
    { header: "공통 정의", width: 44 },
    { header: "추가 충족요건", width: 36 },
    { header: "구분 질문", width: 40 },
  ];
  [...LEVELS].reverse().forEach((l) => wl.addRow([l.level, l.group, l.name, l.definition, l.requirement, l.question]));
  wl.eachRow((row, n) => {
    row.eachCell((c, col) => {
      c.font = { ...FONT, bold: n === 1 || col === 1 };
      c.border = BOX;
      if (n === 1) c.fill = GRAY;
      c.alignment = { vertical: "top", horizontal: col === 1 ? "center" : "left", wrapText: true };
    });
  });

  // ── 시트 4: 입력 원문 (사용자가 넣은 그대로 보존) ──
  const wi = wb.addWorksheet("입력_원문");
  wi.columns = [{ width: 16 }, { width: 90 }];
  [["직무명", d.jobName], ["산업·회사 특성", d.industry], ["KRA·주요 업무", d.kraText]].forEach(([k, v]) => {
    const row = wi.addRow([k, v]);
    row.getCell(1).font = { ...FONT, bold: true };
    row.getCell(1).fill = GRAY;
    row.getCell(2).font = FONT;
    row.eachCell((c) => {
      c.border = BOX;
      c.alignment = { vertical: "top", wrapText: true };
    });
    row.height = rowHeight([String(v || "")], 180);
  });

  const buf = await wb.xlsx.writeBuffer();
  const blob = new Blob([buf], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${safeFileName(d.jobName)}_10레벨_성과책임.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
