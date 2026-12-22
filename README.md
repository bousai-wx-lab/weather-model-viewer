# Weather Model Viewer

気象庁のMSM・GSM、ECMWF IFS、NOAA/NCEPのGFSの計算結果を地図で見比べ、外出や移動前に雨・雪・風などの見通しを確認するBousai Wx Labのツールです。

[Weather Model Viewerを開く](https://bousai-wx-lab.github.io/weather-model-viewer/)

## 使い方

- 最初はMSMの1画面で、寒候期用の「地上気圧・降水・降雪（上空考慮）」を表示します。「クイック設定」で暖候期用・寒候期用の組み合わせを選び、「重ね合わせ」でSurface・Upper・指数のレイヤーを個別に追加できます。
- 各モデルは地上と上層がそろった最新の初期値から開きます。閲覧中に新しい初期値がそろうと画面で知らせ、「通知音」がオンで音を再生できる場合は音も鳴ります。閲覧中の初期値・予報時刻は保ち、「最新」か一覧から切り替えます。日時は日本時間で、FTは初期値からの経過時間です。
- 地図をクリック・タップすると、その地点付近の天気、気温、降水量、降雪量（上空考慮）、風、相対湿度の時系列が表示されます。カーソルを置くと、表示中のレイヤーの地点値を確認できます。
- 「Tools」から最大3画面のマルチビュー、Sounding（鉛直分布）、Cross section（鉛直断面）、3D Viewer、Draw（作図）を開けます。操作や計算の説明は画面の「使い方・出典」にあります。各画面のブランドアイコンを押すと[気象予報士パパの防災ラボ](https://bousai-wx-lab.com/)のトップページが開きます。

## データと出典

- MSM・GSM・GFSとECMWF IFSの地上は[Open-Meteo on AWS](https://registry.opendata.aws/open-meteo/)の公開格子、ECMWF IFSの上層は[ECMWF Open Data](https://www.ecmwf.int/en/forecasts/datasets/open-data)を使います（[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/deed.ja)）。Bousai Wx Labで日本周辺へ切り出し、単位換算・補間・作図を行います。MSMの降水は直前1時間、GSMは直前6時間、ECMWF IFS・GFSは予報時刻に応じた配信元の時間幅です。
- 「降雪（地上雪水比）」は地上2 m気温、「降雪（上空考慮）」は実標高と上空の気温を使います。降水相は全4モデル共通の判定で、雨・雪・みぞれ・着氷性の雨（低／高）・凍雨を推定します。防災判断には[気象庁の最新情報](https://www.jma.go.jp/bosai/)をご確認ください。
- 標高と詳細な背景地図は[国土地理院](https://maps.gsi.go.jp/development/ichiran.html)、広域の海岸線と境界は[Natural Earth](https://www.naturalearthdata.com/about/terms-of-use/)と[geoBoundaries](https://www.geoboundaries.org/)のデータを使います。県境の派生データは [© OpenStreetMap contributors](https://www.openstreetmap.org/copyright)、[ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/) です。3Dの地名・近景の建物は[OpenFreeMap](https://openfreemap.org)、[© OpenMapTiles](https://www.openmaptiles.org/)、[© OpenStreetMap contributors](https://www.openstreetmap.org/copyright) のデータを使います。

## 更新と配備

MSM・GSM・GFSは配信が残る約3か月の初期値から選べます。ECMWF IFSは地上と上層がそろう配備済みの初期値を表示します。表示中は高速表示用の初期値一覧を1分ごとに確認し、配信元の新着候補は5分ごととタブの再表示時に確認します。

気象データはモデル別に配信します。GitHub Actionsは、毎時MSMは01分、GSMは02分、ECMWF IFSは03分、GFSは04分を起点として、それぞれ5分間隔で新着を確認します。Cloudflareも各モデルを10分間隔で監視し、新着や追加の予報時刻がある場合に更新を起動します。

詳しい開発仕様はBousaiWxLabのWeather Model Viewer正本で管理しています。
