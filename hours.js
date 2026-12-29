// Minimal parser for the common OSM opening_hours patterns, e.g.
//   "Mo-Fr 07:00-22:00; Sa 08:00-23:00; Su off", "24/7", "Mo-Th,Su 09:00-01:00"
// Returns null for anything it doesn't understand, so the UI can show "unknown".
(function (root) {
  const DAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];
  const DAY_RE = "(?:Mo|Tu|We|Th|Fr|Sa|Su)";
  const SELECTOR = new RegExp(`^(${DAY_RE}(?:-${DAY_RE})?(?:,${DAY_RE}(?:-${DAY_RE})?)*)\\s+(.*)$`);
  const RANGE = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})\+?$/;

  function parseDays(sel) {
    const out = [];
    for (const part of sel.split(",")) {
      const [a, b] = part.split("-").map((d) => DAYS.indexOf(d));
      if (b === undefined) out.push(a);
      else for (let i = a; ; i = (i + 1) % 7) { out.push(i); if (i === b) break; }
    }
    return out;
  }

  function parse(src) {
    if (!src) return null;
    const s = src.trim();
    const week = Array.from({ length: 7 }, () => []);
    if (s === "24/7") return week.map(() => [[0, 1440]]);
    for (let rule of s.split(";")) {
      rule = rule.trim();
      if (!rule || /^(PH|SH)\b/.test(rule)) continue; // holiday-only rules
      rule = rule.replace(/,\s*PH\b/g, "");
      let days = [0, 1, 2, 3, 4, 5, 6];
      let rest = rule;
      const sel = rule.match(SELECTOR);
      if (sel) { days = parseDays(sel[1]); rest = sel[2].trim(); }
      const ranges = [];
      if (!/^(off|closed)$/i.test(rest)) {
        for (const r of rest.split(",")) {
          const m = r.trim().match(RANGE);
          if (!m) return null;
          const start = +m[1] * 60 + +m[2];
          let end = +m[3] * 60 + +m[4];
          if (end <= start) end += 1440; // past midnight
          ranges.push([start, end]);
        }
      }
      for (const d of days) week[d] = ranges; // later rules override earlier ones
    }
    return week;
  }

  // true / false / null (unknown)
  function isOpen(week, date) {
    if (!week) return null;
    const day = (date.getDay() + 6) % 7;
    const min = date.getHours() * 60 + date.getMinutes();
    if (week[day].some(([a, b]) => min >= a && min < b)) return true;
    const prev = week[(day + 6) % 7];
    return prev.some(([, b]) => b > 1440 && min + 1440 < b);
  }

  root.Hours = { parse, isOpen };
})(this);
