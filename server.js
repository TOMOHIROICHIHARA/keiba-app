const express = require("express");
const fs = require("fs");
const path = require("path");
const cheerio = require("cheerio");
const iconv = require("iconv-lite");

const app = express();
app.use(express.json());
app.use("/static", express.static(path.join(__dirname, "static")));

// --- CSV読み込み ---
function loadRaceData() {
  const csv = fs.readFileSync(
    path.join(__dirname, "data", "sample_races.csv"),
    "utf-8"
  );
  const lines = csv.trim().split("\n");
  const headers = lines[0].split(",");
  return lines.slice(1).map((line) => {
    const vals = line.split(",");
    const row = {};
    headers.forEach((h, i) => (row[h] = vals[i]));
    return row;
  });
}

// --- AIモデル ---
function buildModel(data) {
  const jockeyStats = {};
  data.forEach((r) => {
    const j = r.jockey;
    if (!jockeyStats[j]) jockeyStats[j] = { wins: 0, total: 0 };
    jockeyStats[j].total++;
    if (parseInt(r.finish_position) === 1) jockeyStats[j].wins++;
  });
  const jockeyWinRate = {};
  for (const [j, s] of Object.entries(jockeyStats)) {
    jockeyWinRate[j] = s.wins / s.total;
  }

  const popStats = {};
  data.forEach((r) => {
    const p = r.popularity;
    if (!popStats[p]) popStats[p] = { wins: 0, total: 0 };
    popStats[p].total++;
    if (parseInt(r.finish_position) === 1) popStats[p].wins++;
  });
  const popWinRate = {};
  for (const [p, s] of Object.entries(popStats)) {
    popWinRate[p] = s.wins / s.total;
  }

  const oddsRanges = [
    { min: 0, max: 3, wins: 0, total: 0 },
    { min: 3, max: 6, wins: 0, total: 0 },
    { min: 6, max: 10, wins: 0, total: 0 },
    { min: 10, max: 20, wins: 0, total: 0 },
    { min: 20, max: 999, wins: 0, total: 0 },
  ];
  data.forEach((r) => {
    const odds = parseFloat(r.odds);
    const range = oddsRanges.find((rng) => odds >= rng.min && odds < rng.max);
    if (range) {
      range.total++;
      if (parseInt(r.finish_position) === 1) range.wins++;
    }
  });
  const oddsWinRate = oddsRanges.map((rng) => ({
    ...rng,
    rate: rng.total > 0 ? rng.wins / rng.total : 0,
  }));

  return { jockeyWinRate, popWinRate, oddsWinRate };
}

// --- 予測 (コース・過去成績対応版) ---
function predict(model, horses, courseInfo) {
  const surface = courseInfo?.surface || "turf";
  const distance = parseInt(courseInfo?.distance) || 1600;
  const condition = courseInfo?.condition || "good";

  // コース適性: 距離カテゴリ
  let distCat; // sprint / mile / mid / long
  if (distance <= 1200) distCat = "sprint";
  else if (distance <= 1600) distCat = "mile";
  else if (distance <= 2200) distCat = "mid";
  else distCat = "long";

  // 馬場状態補正: 重馬場ではパワー型(重い馬)が有利
  const condWeight = { good: 0, slightly_heavy: 0.3, heavy: 0.6, bad: 0.9 };
  const condFactor = condWeight[condition] || 0;

  const results = horses.map((h) => {
    const odds = parseFloat(h.odds) || 10;
    const pop = String(h.popularity || "5");
    const hw = parseFloat(h.horse_weight) || 480;
    const lastFinish = parseInt(h.last_finish) || 0;
    const avgFinish = parseFloat(h.avg_finish) || 0;
    const topRate = parseFloat(h.top2_rate) || 0;

    // --- 騎手評価 (20%) ---
    const jockeyRaw = model.jockeyWinRate[h.jockey] || 0.1;
    const jockeyScore = Math.min(jockeyRaw * 2, 1); // 0-1に正規化

    // --- オッズ・人気評価 (20%) ---
    const oddsRange = model.oddsWinRate.find(
      (r) => odds >= r.min && odds < r.max
    );
    const oddsRaw = oddsRange ? oddsRange.rate : 0.05;
    const popRaw = model.popWinRate[pop] || 0.05;
    const oddsPopScore = Math.min((oddsRaw + popRaw) * 1.5, 1);

    // --- 過去成績評価 (35%) ---
    let pastScore = 0.3; // デフォルト(データなしの場合)
    if (lastFinish > 0 || avgFinish > 0 || topRate > 0) {
      // 前走着順 (1着=1.0, 2着=0.85, 3着=0.7 ...)
      const lastScore =
        lastFinish > 0 ? Math.max(0, 1 - (lastFinish - 1) * 0.15) : 0.3;
      // 平均着順 (低いほど良い)
      const avgScore =
        avgFinish > 0 ? Math.max(0, 1 - (avgFinish - 1) * 0.12) : 0.3;
      // 連対率 (そのまま)
      const rateScore = topRate / 100;

      pastScore = lastScore * 0.4 + avgScore * 0.35 + rateScore * 0.25;
    }

    // --- コース適性評価 (25%) ---
    // 馬体重ベースの距離適性
    let distScore;
    if (distCat === "sprint") {
      // 短距離: 軽い馬が有利 (440-470)
      distScore = Math.max(0, 1 - Math.abs(hw - 455) / 80);
    } else if (distCat === "mile") {
      // マイル: 中間 (460-490)
      distScore = Math.max(0, 1 - Math.abs(hw - 475) / 80);
    } else if (distCat === "mid") {
      // 中距離: やや重め (470-500)
      distScore = Math.max(0, 1 - Math.abs(hw - 485) / 80);
    } else {
      // 長距離: スタミナ型 (470-490)
      distScore = Math.max(0, 1 - Math.abs(hw - 480) / 70);
    }

    // ダート補正: ダートではパワー(重い馬)が有利
    if (surface === "dirt") {
      distScore = Math.max(0, 1 - Math.abs(hw - 490) / 70);
    }

    // 馬場状態補正
    const heavyBonus = condFactor * (hw >= 480 ? 0.15 : -0.05);
    const courseScore = Math.min(Math.max(distScore + heavyBonus, 0), 1);

    // --- 総合スコア ---
    const totalScore =
      jockeyScore * 0.2 +
      oddsPopScore * 0.2 +
      pastScore * 0.35 +
      courseScore * 0.25;

    return {
      horse_name: h.horse_name,
      umaban: h.umaban || "",
      jockey: h.jockey,
      odds: h.odds,
      win_probability: 0,
      _rawScore: totalScore,
      breakdown: {
        jockey: Math.round(jockeyScore * 100),
        odds: Math.round(oddsPopScore * 100),
        past: Math.round(pastScore * 100),
        course: Math.round(courseScore * 100),
      },
    };
  });

  // スコアを正規化して勝率(%)に変換
  const totalRaw = results.reduce((s, r) => s + r._rawScore, 0);
  results.forEach((r) => {
    r.win_probability = Math.round((r._rawScore / totalRaw) * 1000) / 10;
    delete r._rawScore;
  });

  results.sort((a, b) => b.win_probability - a.win_probability);

  const marks = ["◎", "○", "▲", "△"];
  results.forEach((r, i) => {
    r.rank = i + 1;
    r.mark = marks[i] || "";
  });

  // 馬連おすすめ買い目
  const umaren = [];
  if (results.length >= 2) {
    const pairs = [
      [0, 1],
      [0, 2],
      [0, 3],
      [1, 2],
    ];
    for (const [a, b] of pairs) {
      if (results[a] && results[b]) {
        umaren.push({
          horse_a: results[a].horse_name,
          horse_b: results[b].horse_name,
          umaban_a: results[a].umaban,
          umaban_b: results[b].umaban,
          mark_a: results[a].mark,
          mark_b: results[b].mark,
          label: `${results[a].mark}-${results[b].mark}`,
          confidence: Math.round(
            (results[a].win_probability + results[b].win_probability) * 10
          ) / 10,
        });
      }
    }
  }

  return { results, umaren };
}

// --- モデル学習 ---
const raceData = loadRaceData();
const model = buildModel(raceData);
console.log("AI model trained with", raceData.length, "records");

// --- netkeiba.comスクレイピング ---
async function fetchNetkeibaPage(url) {
  const headers = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    Accept: "text/html,application/xhtml+xml",
    "Accept-Language": "ja,en;q=0.9",
  };
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`ページの取得に失敗しました (${res.status})`);

  const buffer = Buffer.from(await res.arrayBuffer());
  const rawText = buffer.toString("utf-8");
  if (
    rawText.includes("charset=euc-jp") ||
    rawText.includes("EUC-JP") ||
    rawText.includes("\ufffd")
  ) {
    return iconv.decode(buffer, "euc-jp");
  }
  return rawText;
}

async function scrapeHorsePastResults(horseId) {
  try {
    const html = await fetchNetkeibaPage(
      `https://db.netkeiba.com/horse/${horseId}/`
    );
    const $ = cheerio.load(html);
    const finishes = [];

    $("table.db_h_race_results tbody tr").each((i, row) => {
      if (i >= 5) return false; // 直近5走
      const pos = $(row).find("td:nth-child(12)").text().trim();
      const posNum = parseInt(pos);
      if (!isNaN(posNum)) finishes.push(posNum);
    });

    if (finishes.length === 0) return { last_finish: 0, avg_finish: 0, top2_rate: 0 };

    const lastFinish = finishes[0];
    const avgFinish =
      Math.round((finishes.reduce((a, b) => a + b, 0) / finishes.length) * 10) /
      10;
    const top2Count = finishes.filter((f) => f <= 2).length;
    const top2Rate = Math.round((top2Count / finishes.length) * 100);

    return { last_finish: lastFinish, avg_finish: avgFinish, top2_rate: top2Rate };
  } catch {
    return { last_finish: 0, avg_finish: 0, top2_rate: 0 };
  }
}

async function scrapeNetkeiba(url) {
  const match = url.match(/race_id=(\d+)/);
  if (!match)
    throw new Error(
      "無効なURLです。netkeiba.comのレースURLを入力してください"
    );

  const raceId = match[1];
  const shutubaUrl = `https://race.netkeiba.com/race/shutuba.html?race_id=${raceId}`;
  const html = await fetchNetkeibaPage(shutubaUrl);
  const $ = cheerio.load(html);

  // レース名
  const titleText = $("title").text().trim();
  const titleMatch = titleText.match(/(.+?)\s*出馬表\s*\|\s*(\S+)\s*(\S+)/);
  let raceName;
  if (titleMatch) {
    raceName = `${titleMatch[3]} ${titleMatch[1]}`;
  } else {
    raceName = $(".RaceName").text().trim() || $("h1").first().text().trim() || "不明なレース";
  }

  // コース情報を抽出 ("ダ1200m (右)" "芝2400m (左)" など)
  const raceDataText = $(".RaceList_Item02, .RaceData01, .RaceData").text();
  let surface = "turf";
  let distance = 1600;
  let condition = "good";

  const courseMatch = raceDataText.match(/(芝|ダ)\s*(\d{3,5})/);
  if (courseMatch) {
    surface = courseMatch[1] === "ダ" ? "dirt" : "turf";
    distance = parseInt(courseMatch[2]);
  }
  const condMatch = raceDataText.match(/(良|稍重|重|不良)/);
  if (condMatch) {
    const condMap = { 良: "good", 稍重: "slightly_heavy", 重: "heavy", 不良: "bad" };
    condition = condMap[condMatch[1]] || "good";
  }

  const horses = [];
  const seenHorses = new Set();
  const horseIds = [];

  $("table.Shutuba_Table tbody tr").each((_, row) => {
    const $row = $(row);
    const horseInfoTd = $row.find("td.HorseInfo");
    if (horseInfoTd.length === 0) return;

    const horseLink = horseInfoTd.find("a").first();
    const horseName = horseLink.text().trim();
    if (!horseName) return;
    if (seenHorses.has(horseName)) return;
    seenHorses.add(horseName);

    // 馬番を取得 (td class="Umaban1 Txt_C" など)
    const umaban = $row.find('td[class*="Umaban"]').first().text().trim() || "";

    // 馬IDを取得(過去成績取得用)
    const href = horseLink.attr("href") || "";
    const idMatch = href.match(/horse\/(\d+)/);
    const horseId = idMatch ? idMatch[1] : null;

    const jockey = $row
      .find("td.Jockey a")
      .first()
      .text()
      .trim()
      .replace(/^[▲△★◇☆]/, "");

    let age = "3";
    const bareiText =
      $row.find("td.Barei").text().trim() ||
      $row.find('td[class*="Barei"]').text().trim();
    if (bareiText) {
      const ageMatch = bareiText.match(/(\d+)/);
      if (ageMatch) age = ageMatch[1];
    }

    let weight = "57";
    $row.find("td.Txt_C").each((_, td) => {
      const text = $(td).text().trim();
      if (
        text.match(/^\d{2}(\.\d)?$/) &&
        parseFloat(text) >= 48 &&
        parseFloat(text) <= 62
      ) {
        weight = text;
      }
    });

    let horseWeight = "480";
    const weightText = $row.find("td.Weight").text().trim();
    if (weightText) {
      const wMatch = weightText.match(/^(\d{3,})/);
      if (wMatch) horseWeight = wMatch[1];
    }

    let odds = "0";
    const oddsSpan = $row.find('span[id^="odds-1"]').first().text().trim();
    if (oddsSpan && oddsSpan !== "---.-" && !isNaN(parseFloat(oddsSpan))) {
      odds = oddsSpan;
    }

    let popularity = "0";
    const ninkiSpan = $row.find('span[id^="ninki-1"]').first().text().trim();
    if (ninkiSpan && ninkiSpan !== "**" && parseInt(ninkiSpan) > 0) {
      popularity = ninkiSpan;
    } else {
      const ninkiTd = $row.find("td.Popular_Ninki").text().trim();
      if (ninkiTd && ninkiTd !== "**" && parseInt(ninkiTd) > 0) {
        popularity = ninkiTd;
      }
    }

    horses.push({
      horse_name: horseName,
      umaban,
      jockey,
      weight,
      odds,
      popularity,
      age,
      horse_weight: horseWeight,
      last_finish: 0,
      avg_finish: 0,
      top2_rate: 0,
    });
    horseIds.push(horseId);
  });

  if (horses.length === 0) {
    throw new Error(
      "出走馬データを取得できませんでした。レースURL（出馬表ページ）を確認してください"
    );
  }

  // 過去成績を並列取得
  const pastResults = await Promise.all(
    horseIds.map((id) => (id ? scrapeHorsePastResults(id) : Promise.resolve({ last_finish: 0, avg_finish: 0, top2_rate: 0 })))
  );
  horses.forEach((h, i) => {
    h.last_finish = pastResults[i].last_finish;
    h.avg_finish = pastResults[i].avg_finish;
    h.top2_rate = pastResults[i].top2_rate;
  });

  // オッズ・人気のフォールバック
  const hasOdds = horses.some((h) => parseFloat(h.odds) > 0);
  if (!hasOdds) {
    horses.forEach((h, i) => {
      h.odds = String(Math.round((2 + i * 3.5) * 10) / 10);
    });
  }
  if (horses.every((h) => h.popularity === "0")) {
    const sorted = [...horses]
      .map((h, i) => ({ h, i }))
      .sort((a, b) => parseFloat(a.h.odds) - parseFloat(b.h.odds));
    sorted.forEach(({ h }, rank) => (h.popularity = String(rank + 1)));
  }

  const courseInfo = { surface, distance, condition };
  return { raceName, horses, courseInfo };
}

// --- ルーティング ---
app.get("/", (req, res) => {
  const jockeys = [...new Set(raceData.map((r) => r.jockey))].sort();
  let html = fs.readFileSync(
    path.join(__dirname, "templates", "index.html"),
    "utf-8"
  );
  const optionsHtml = jockeys
    .map((j) => `<option value="${j}">${j}</option>`)
    .join("\n");
  html = html.replace("{{JOCKEY_OPTIONS}}", optionsHtml);
  res.send(html);
});

app.post("/predict", (req, res) => {
  const { horses, courseInfo } = req.body;
  if (!horses || horses.length < 2) {
    return res.status(400).json({ error: "2頭以上の馬を入力してください" });
  }
  const prediction = predict(model, horses, courseInfo);
  res.json(prediction);
});

app.post("/scrape", async (req, res) => {
  const { url } = req.body;
  if (!url) {
    return res.status(400).json({ error: "URLを入力してください" });
  }
  try {
    const data = await scrapeNetkeiba(url);
    res.json(data);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get("/past_races", (req, res) => {
  const races = {};
  raceData.forEach((r) => {
    const id = r.race_id;
    if (!races[id]) races[id] = { race_name: r.race_name, horses: [] };
    races[id].horses.push({
      horse_name: r.horse_name,
      jockey: r.jockey,
      odds: r.odds,
      finish_position: parseInt(r.finish_position),
    });
  });
  for (const race of Object.values(races)) {
    race.horses.sort((a, b) => a.finish_position - b.finish_position);
  }
  res.json({ races });
});

const PORT = 5000;
app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
