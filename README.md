# Pszczyna Drive 3D

Prototyp gry przeglądarkowej 3D z rzeczywistym układem ulic centrum Pszczyny.

## Uruchomienie

Wymagania: Node.js 22 lub nowszy.

```powershell
npm.cmd install
npm.cmd run fetch-map
npm.cmd run build
npm.cmd start
```

Otwórz `http://127.0.0.1:4173`.

Do pracy developerskiej można użyć `npm.cmd run dev`.
Testy: `npm.cmd test`.

## Konfiguracja

Masa pojazdu, moc, limity prędkości, tłumienie, skręt i ustawienia kamery oraz minimapy
są przechowywane w `public/config/game.json`. Po zmianie pliku uruchom ponownie budowę
`npm.cmd run build`.
Punkty POI można przypisywać do modeli GLB przez sekcję `poiModels`. Klucz to dokładny
typ eksportowany przez dane świata (np. `amenity:fountain`), a wartość to ścieżka
względem katalogu projektu:

```json
"poiModels": {
  "amenity:fountain": "models/props/fountain.glb"
}
```

Dodatkowo każdy wpis może być obiektem z opcjonalnymi parametrami:
`scale`, `offset` (`[x, y, z]`), `rotationY`, `castShadow` i `receiveShadow`.
Ławki, kosze i wiaty przystankowe (wbudowane lub podmienione w `poiModels`) są obracane
przodem do najbliższej ścieżki lub jezdni, a obiekty oznaczone na samej drodze są odsuwane
na jej prawą stronę. Model powinien mieć długą oś wzdłuż X i przód skierowany w +Z;
`rotationY` i `offset` są stosowane względem tak obróconego modelu.
Pliki `.glb` z katalogu `models/` są dołączane do buildu automatycznie (`import.meta.glob`),
więc ścieżki `models/...` działają także po `npm.cmd run build`; można też podać
pełny adres URL lub ścieżkę zaczynającą się od `/`. Gdy model nie istnieje, POI nadal
wyświetla się z dotychczasowym stylem proceduralnym.
Panel „Ustawienia” pozwala wybrać jakość (rozdzielczość renderowania, zagęszczenie
drzew i trawy, jakość cieni, AO i bloom), włączyć/wyłączyć cienie, zmienić zasięg
renderowania, porę dnia (suwak i opcjonalny upływ czasu — doba trwa ok. 24 minuty)
oraz pogodę (bezchmurnie, pochmurno, deszcz, mgła). Wybory są zapamiętywane w przeglądarce.
Presety w `graphics.qualityPresets` przyjmują dodatkowo `ao`, `aoSamples`, `bloom` i
`grassDensity`; `graphics.startHour` ustawia porę dnia na start, a `graphics.morningMist`
wyłącza poranną mgłę.

## Model jazdy

Napęd ma ograniczoną moc (`enginePower`, W): siła napędowa to `min(maxDriveForce, P / v)`,
więc auto mocno rusza i coraz wolniej przyspiesza (0–100 km/h ok. 9 s). Prędkość
maksymalną (ok. 133 km/h, twardy limit `maxSpeed`) wyznacza opór powietrza (`dragCoefficient · v²`)
oraz opór toczenia; bez gazu działa hamowanie silnikiem. Gaz i hamulec narastają płynnie
(`throttleRise`, `brakeRise`), hamulce nigdy nie pchają auta do tyłu, a `S` po zatrzymaniu
przełącza na wsteczny. Z 50 km/h auto zatrzymuje się na ok. 14 m.

Skręt to model rowerowy z kątami znoszenia opon: przednia i tylna oś dają siłę boczną
`−Cα · α` (`corneringStiffnessFront/Rear`), ograniczoną przyczepnością `μ · nacisk osi`
(`tireFriction`, rozkład masy `frontAxleShare`). Siły przyspieszają auto bokiem i obracają je
przez moment i bezwładność, więc auto wchodzi w zakręt płynnie, a na granicy przyczepności
podsterowuje lub wpada w poślizg. Skręcone przednie koło hamuje auto w zakręcie. Ręczny
(`Spacja`) odbiera tylnej osi część przyczepności (`handbrakeRearGrip`) i pozwala wprowadzić
auto w poślizg. Poniżej ok. 3–6 m/s (i na wstecznym) model płynnie przechodzi w skręt
kinematyczny (`v · tan δ / rozstaw osi`). Kąt skrętu maleje z prędkością, a kierownica
wraca do środka szybciej, niż się skręca. Nadwozie przechyla się w zakrętach i nurkuje przy
hamowaniu (`bodyRoll`, `bodyPitch`, wyłącznie wizualnie). Siły są czyszczone na początku
każdego kroku fizyki (Rapier zachowuje je między krokami); podłoże ma zerowe tarcie
kontaktowe, bo przyczepność opon jest modelowana osobno. Fizyka liczy się ze stałym
krokiem 60 Hz, a obraz interpoluje położenie auta między krokami.

Charakterystykę sprawdzają testy symulacyjne w `tests/driving.test.js`.

Model skrętu: [Tesla Roadster Sim — tyres.js](https://github.com/ozgrozer/tesla-roadster-sim/blob/main/js/sim/tyres.js).
Semantyka sił i masy: [Rapier — rigid bodies](https://rapier.rs/docs/user_guides/javascript/rigid_bodies/#forces-and-impulses).

## Sterowanie

- `W` / `↑` — przyspieszanie
- `S` / `↓` — hamowanie, po zatrzymaniu cofanie
- `A` / `D` / `←` / `→` — skręt
- `Spacja` — hamulec ręczny
- `R` — reset pojazdu
- `Scroll` — zmiana odległości kamery

Punkt startowy można zmienić w panelu „Ustawienia”: kliknij mapę, aby dopasować
wskazanie do najbliższej jezdni, a następnie zatwierdź. Wybór jest zapamiętywany
w przeglądarce i używany przy kolejnym uruchomieniu.

## Edytor plików OSM

Po uruchomieniu przez `npm.cmd start` wybierz **Ustawienia → Edytuj pliki OSM**.
Graficzny edytor wyświetla węzły i linie na mapie. Umożliwia przesuwanie węzłów,
dodawanie nowych węzłów i linii, zaznaczanie obiektów, usuwanie ich oraz edycję
znaczników OSM. Po zaznaczeniu węzła można zmieniać jego współrzędne, a po
zaznaczeniu linii — przeglądać jej parametry. Klucze i wartości znaczników mają
osobne, edytowalne pola z możliwością usunięcia znacznika. Dostępne są wyszukiwarka
obiektów, cofanie i ponawianie zmian oraz dopasowanie widoku do mapy.
Scroll myszy zmienia przybliżenie, a środkowy przycisk przesuwa mapę.
Można pobrać edytowaną wersję lub zapisać ją na serwerze. Przed każdym zapisem
istniejący plik jest kopiowany obok jako `<nazwa>.osm.bak`.
Po edycji uruchom ponownie `npm.cmd run fetch-map` i `npm.cmd run build`, aby odświeżyć
dane gry.

## Dane i licencja

`npm.cmd run fetch-map` scala lokalne pliki `map_pszczyna.osm` i `map.osm` (te, które istnieją)
do `public/world-data/`: `base.json` (sieć dróg, obszary, linie, miejsca i lista kafelków)
oraz `tiles/{x}_{z}.json` — kafelki 256 × 256 m z budynkami, drzewami i POI. Budynek trafia
do kafelka, w którym leży środek jego obrysu; sąsiednie kafelki dostają tylko jego obrys jako
przeszkodę dla generowanej roślinności. Elementy występujące w kilku plikach są
deduplikowane po identyfikatorze OSM (wygrywa wyższa `version`). Inne pliki można podać jawnie:

```powershell
npm.cmd run fetch-map -- map_pszczyna.osm
```

Logika konwersji znajduje się w `scripts/osm-export.mjs` (testy: `tests/osm-export.test.js`).
Wynik jest zapisywany bez wcięć, ze współrzędnymi zaokrąglonymi do ~1 cm.

Wykorzystywane dodatkowo znaczniki OSM:
- wewnętrzne pierścienie multipoligonów (`role=inner`) — dziedzińce budynków i polany w lasach,
- `landuse=farmland/orchard/allotments/farmyard/religious/flowerbed`, place i deptaki (`area=yes`),
  w sadach generowane są rzędy drzew owocowych, `natural=tree_row` daje szpaler drzew,
- `power=line/minor_line` z podporami `power=tower/pole` — kratownicowe słupy, słupy drewniane
  i zwisające przewody,
- `maxspeed` (także `PL:urban`, `PL:zone30` itp.) — znak ograniczenia prędkości w HUD, który
  pulsuje przy przekroczeniu; bez znacznika przyjmowane są polskie domyślne wartości dla
  `residential` (50) i `living_street` (20),
- `bridge=*` — balustrady wzdłuż mostów; `tunnel=*` — przepusty i tunele kolejowe nie są rysowane
  na powierzchni; nieczynne linie kolejowe (`abandoned`, `disused`) są pomijane,
- `highway=traffic_signals/stop/give_way` — sygnalizatory (na szerokich drogach z wysięgnikiem),
  znaki B-20 i A-7 oraz linie zatrzymania i „zęby rekina”. Eksporter wyznacza z topologii węzłów,
  którego ruchu dotyczy znak: `direction=forward/backward`, a bez niego — ruch w stronę bliższego
  skrzyżowania; znak w samym węźle skrzyżowania dotyczy drogi niższej klasy i stoi przed jezdnią
  główną,
- `lanes` — linie środkowe i rozdzielające pasy (przerywane, wygaszane na skrzyżowaniach),
  `turn:lanes`, `turn:lanes:forward/backward` — strzałki kierunkowe przed końcem odcinka,
- `building=church/chapel` — wieża z zegarem i hełmem na zachodnim końcu osi świątyni,
- `roof:material` i `building:material` — kolor dachu i elewacji, gdy nie ma `*:colour`,
- `barrier=*` (żywopłoty, płoty, mury) — rysowane jako pionowe ściany o typowej lub
  oznaczonej (`height`) wysokości; tory mają podsypkę i dwie szyny.

Eksport obejmuje drogi wraz z nawierzchnią, budynki z typem i wysokością, obszary
użytkowania terenu, wodę, kolej, bariery, drzewa i oznaczone punkty POI. Drzewa są
oznaczone w OSM oraz rozmieszczane deterministycznie w lasach i parkach; drzewa z
jezdni są odfiltrowywane, a generowane omijają drogi, budynki i zinwentaryzowane drzewa.
Nazwy ulic, miejscowości i nazwanych obszarów są zachowywane w eksporcie; HUD pokazuje
najbliższą ulicę oraz lokalizację OSM, jeśli są dostępne.
Typy nawierzchni wpływają na wygląd dróg, a kierunek pasów na przejściach uwzględnia
przebieg pobliskich chodników. Typ `building=*` wybiera profil
elewacji, dachu, domyślnej wysokości i okien; każdy rozpoznany typ ma własne
subtelne warianty kolorów i proporcji. Przetwarzanie jest lokalne: bez zapytań
sieciowych i bez korzystania z publicznego Overpass API.
Chodniki OSM przy ulicach są podniesione ponad teren i mają krawędzie 3D;
okna, ramy i parapety rysuje shader fasady (patrz „Grafika”). Oznaczone drzewa oraz
część roślinności w parkach i lasach używają modeli dębu i sosny
(`models/trees/oak.glb`, `models/trees/pine.glb`);
pozostałe drzewa zachowują lekkie sylwetki, a powtarzalne modele są instancjonowane.
Krawężniki są generowane wzdłuż krawędzi dróg. Chodniki są odsuwane od jezdni, a
fragmenty chodników i krawężników wchodzące w obrys przejezdnej drogi są odcinane
na podstawie przestrzennego indeksu segmentów dróg. W parkach, terenach zielonych
i parkingach chodniki pozostają płaskie, a krawężniki nie są rysowane wewnątrz
tych obszarów; w tych miejscach ścieżki są nieco szersze, jaśniejsze i renderowane
nad powierzchnią terenu, by były czytelne z większej odległości.
Ławki i wiaty przystankowe korzystają z modeli GLB w `models/props/`; kosze są
generowane z OSM `amenity=waste_basket`. Orientacja ławek, wiat i ramion lamp
wynika z przebiegu pobliskich ścieżek i dróg. Samochód korzysta z modelu
`models/vehicles/yellow-cab.glb`.
Cienie PCF śledzą auto, wykorzystują ciaśniejszy obszar renderowania, filtr miękki i
stabilizację texeli. Model auta rzuca cienie, otrzymuje cienie i używa dodatkowego,
miękkiego cienia kontaktowego. Oświetlenie łączy światło nieba, światło kierunkowe i
filmowe mapowanie tonów.
Trawniki i parki otrzymują proceduralną teksturę oraz lekkie, instancjonowane
kępki trawy.

### Grafika

- **Warstwy płaskie bez z-fightingu**: teren, obszary, woda, torowisko, boiska, jezdnie i
  oznakowanie nie korzystają z bufora głębi — rysują się w ustalonej kolejności
  (`GROUND_ORDER` w `client/world.js`), więc nakładające się powierzchnie nie migoczą.
- **Postprocessing** (`client/postprocessing.js`): scena w buforze half-float → GTAO
  (okluzja otoczenia) → bloom (lampy, sygnalizatory, okna nocą, słońce) → mapowanie tonów →
  SMAA zamiast MSAA. Cienie zwykłe (bez kaskad), wyśrodkowane na aucie.
- **Niebo i pora dnia** (`client/environment.js`): proceduralne niebo z chmurami, gwiazdami
  i księżycem, renderowane do cubemapy i przez PMREM użyte jako mapa otoczenia (odbicia
  zgodne z niebem). Położenie słońca wynika z szerokości geograficznej Pszczyny. Nocą
  światło kierunkowe przechodzi na księżyc, świecą latarnie (z plamami światła na ziemi),
  losowe okna i reflektory auta. Deszcz to smugi wokół kamery i stopniowo mokra,
  błyszcząca nawierzchnia z kałużami; rano pojawia się mgła.
- **Materiały PBR** (`client/textures.js`): proceduralne tekstury z mapami normalnych i
  chropowatości — trawnik (źdźbła, koniczyna, suche źdźbła; powtarzalność rozbija shader
  drugą, obróconą próbką i dużymi plamami suchej i soczystej trawy), asfalt z pęknięciami, kostka brukowa, tynk, dachówka, siatka ogrodzeniowa;
  UV w metrach, kolory z tagów OSM barwią tekstury.
- **Fasady w shaderze** (`client/materialShaders.js`): okna, ramy, parapety, cokół i drzwi
  wynikają z wysokości i rodzaju budynku (cegła, drewno, wielka płyta, tynk); szyby odbijają
  niebo, nocą część okien się świeci. Dachy: dachówka, blacha lub płaski.
- **Roślinność**: drzewa GLB kołyszą się na wietrze i z daleka płynnie (dithering) przechodzą
  w impostory — 8-kątowe atlasy wypalane przy starcie (`client/treeImpostors.js`). Gęsta
  trawa GPU rośnie w promieniu ~44 m od auta (`client/grassField.js`), żywopłoty
  (`barrier=hedge`) to rzędy krzewów.
- **Detale OSM**: słupki (`barrier=bollard`), hydranty, szyldy sklepów z nazwą z OSM
  (tekstura generowana w workerze), ogrodzenia z siatki ze słupkami, znak D-15 przy
  przystankach i wieże zamku w Pszczynie (`historic=castle`).

## Wydajność

Świat jest strumieniowany kafelkami. Wątek główny wczytuje tylko `base.json` (indeksy dróg
i obszarów, HUD, minimapa), a geometrię kafelków buduje Web Worker (`client/tileWorker.js`)
tym samym kodem `GameWorld`, ale ograniczonym do prostokąta kafelka: obszary są przycinane
(Sutherland–Hodgman), linie dzielone na odcinki, a generowane drzewa mają ziarno z globalnego
indeksu obiektu, więc sąsiednie kafelki łączą się bez szwów. Gotowa scena wraca do wątku
głównego jako bufory przenoszone bez kopiowania (`client/sceneTransfer.js`); części modeli GLB
są przesyłane jako odwołania, a identyczne materiały współdzielone między kafelkami.
`client/tileStreamer.js` ładuje kafelki w zasięgu renderowania od najbliższych (najwyżej dwa
naraz) i zwalnia geometrię oraz kolizje kafelków oddalonych o ponad dwa kafelki poza ten zasięg.
Na starcie czekamy tylko na okolicę punktu startowego (`graphics.startupTileRadius`, domyślnie
300 m) — gra startuje w ~0,7 s zamiast ~8 s. W konsoli dostępne jest `pszczyna.tileStreamer.stats()`.

Kolizje budynków są łączone w jedną siatkę na kafelek. Presety ograniczają rozdzielczość
renderowania i koszt cieni; mapa cieni odświeża się co kilka klatek, a drzewa nie rzucają
osobnych cieni.

LOD kafelków: obiekty oznaczone jako detale (krawężniki, oznakowanie, meble uliczne, POI,
szyldy, ogrodzenia, żywopłoty, kępki trawy) są ukrywane w kafelkach dalszych niż ok. 460 m
(z histerezą). Modele GLB mogą zawierać tekstury KTX2/Basis — transkoder leży w
`public/basis/` i jest podłączony zarówno w wątku głównym, jak i w workerze.

Dane: © OpenStreetMap contributors, licencja ODbL.
