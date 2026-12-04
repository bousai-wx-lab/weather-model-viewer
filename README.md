# Weather Model Viewer

気象庁のMSMとGSMの気象分布を日本周辺の地図で見るBousai Wx Labのツール。モデルと初期値を選び、ヘッダーのスライダーや地図上での左右キーで予報時刻を切り替えられます。地図上の地点をクリックまたはタップすると、最も近いモデル格子の選択要素が時系列で表示されます。時刻は日本時間。FTは初期値からの経過時間です。

[公開版](https://bousai-wx-lab.github.io/weather-model-viewer/)

## データと表示

- 気象庁の数値予報モデルを [Open-Meteo on AWS](https://registry.opendata.aws/open-meteo/) から取得。MSMは緯度0.05°・経度0.0625°、GSMは0.5°。元の格子を東経122〜150°、北緯24〜47°付近に切り出します。
- MSMは対象時刻までの1時間降水量、GSMは対象時刻までの6時間降水量。AWS配信の降水量を0.1 mm単位に丸めて色付けします。色は0.1 mm以上です。各モデルから実際に入手できた規定の予報対象時刻を選びます。欠測と、元データに含まれる負の降水量はデータなしとして灰色で表示します。
- 地上気温は2 m、風は10 mです。風は流線と粒子アニメーションを切り替えられます。海面更正気圧は2 hPa間隔で描画し、他の要素にも重ねられます。平滑化した気圧場から高気圧と低気圧の中心を検出し、H・Lと整数hPaの中心気圧を表示します。
- 降雪量（推定）は、対象時刻の地上気温が0℃未満の格子で降水1 mmを降雪0.7 cmに換算します。MSMは前1時間、GSMは前6時間の降水量を使います。降水中の気温変化や雨雪混在、積雪の変化は扱いません。
- 初期値、対象時間の開始・終了、積算時間、格子間隔を表示します。計算結果には誤差があり得ます。防災判断には [気象庁の情報](https://www.jma.go.jp/bosai/) を参照してください。
- 降水データは [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/deed.ja)。拡大時の海岸線・水域・県境は [国土地理院の最適化ベクトルタイル](https://maps.gsi.go.jp/development/vt.html) を表示します。広域地図の海岸線は [Natural Earth](https://www.naturalearthdata.com/about/terms-of-use/)。県境は [geoBoundaries](https://www.geoboundaries.org/) の [Japan ADM1](https://media.githubusercontent.com/media/wmgeolab/geoBoundaries/main/releaseData/gbOpen/JPN/ADM1/geoBoundaries-JPN-ADM1_simplified.geojson) から切り出したものです。© [OpenStreetMap contributors](https://www.openstreetmap.org/copyright)。県境の派生データは [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/) で boundaries.json に収録しています。

- 地図レイヤーから国土地理院の標準地図、地形（色別標高図・陰影起伏図）、航空写真・衛星画像を表示できます。各レイヤーの濃さを0〜100%で調整でき、気象レイヤーはその上に描画します。レイヤーの出典は [地理院タイル一覧](https://maps.gsi.go.jp/development/ichiran.html) を参照してください。

## 更新と配備

GitHub Actionsで日本時間の毎時11・26・41・56分に両モデルの配信一覧を確認します。新しい完了ランを検知すると、必要なコマを取得し、初期値・対象時刻・格子と変数を照合してから差し替えます。モデルごとに最新の初期値と、取得・検証できた過去の初期値を最大2回分表示します。一方の配信を取得できない場合は、ハッシュを確認した直前の公開データを使用します。初回配備に必要なモデルの取得や検査が一つでも成立しない場合は配備を止めます。画面を開いている間は5分間隔で配備済みデータを確認します。

配備ファイルは、ページ本体、背景地図、公開に必要な気象格子と配備ハッシュです。GitHubへの送信・配備前にソース、Gitの全オブジェクト、作者情報と配備内容を検査します。依存はハッシュ付きで固定した [NumPy](https://pypi.org/project/numpy/2.4.6/) と [omfiles](https://pypi.org/project/omfiles/1.2.0/) です。
