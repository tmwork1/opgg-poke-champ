# opgg-poke-champ

OP.GG Pokemon Champions のシングルバトル使用率を毎日取得し、日付ごとのスナップショットとして保存するリポジトリ。

## データ

| パス | 内容 |
|---|---|
| `data/YYYY-MM-DD.json` | その日(取得時の JST 日付)のスナップショット |
| `data/latest.json` | 最新スナップショットの複製 |

1 ファイルの形(1 種族 1 行):

```jsonc
{
  "schemaVersion": 1,
  "date": "2026-12-05",
  "fetchedAt": "2026-12-05T09:03:07.107Z",
  "source": "https://op.gg/ja/pokemon-champions",
  "format": "single",
  "season": { "id": "m-9", "label": "M-9" },
  "pokemon": [
    {
      "slug": "primarina",
      "name": "アシレーヌ",        // config/opgg-champions-pokemon-map.json で正規化し、英数記号を半角にした種族名
      "sourceName": "アシレーヌ",  // OP.GG の表記そのまま
      "rank": 1,                   // tier ページの使用率順位
      "single": {
        "updatedAt": "2026年12月5日 13:01",
        "moves":     [{ "rank": 1, "usageRate": 99.3, "name": "ムーンフォース" }],
        "items":     [...],
        "abilities": [...],
        "natures":   [...],
        "evs":       [{ "rank": 1, "usageRate": 30.1, "values": { "hp": 32, "attack": 0, ... } }],
        "teammates": [{ "rank": 1, "usageRate": 20.0, "name": "ガブリアス", "slug": "garchomp" }]
      }
    }
  ]
}
```

各 `name`(種族名・技名・持ち物名など)は全角英数記号を半角に揃える(「１０まんボルト」→「10まんボルト」、カタカナはそのまま)。`sourceName` は OP.GG の表記そのまま。

`usageRate` は %。OP.GG は 0.05% 未満を `0` と表示するため `0` は実測値、取得できなかった場合のみ `null`。

## 取得

```sh
node scripts/fetch-usage.mjs                       # data/ に保存
node scripts/fetch-usage.mjs --limit 3 --out x.json  # 動作確認
```

`.github/workflows/fetch-usage.yml` が毎日 JST 4:00 に実行し、`main` へコミットする。1 種族でも取得に失敗した場合はスナップショットを書かずに失敗終了する(部分的なデータは残さない)。

OP.GG に無い表記ゆれ(フォルム名など)は `config/opgg-champions-pokemon-map.json` に slug → 種族名で追記する。
複数の slug が同じ種族名になる場合は、片方を同ファイルの `skip` に入れて種族エントリを1件にする(例: `greninja-battle-bond` は通常の `greninja` のデータを使う)。選出ポケモン欄では同名の採用率を合算する。同名の種族エントリが残っているとスナップショットを保存せずに失敗する。
