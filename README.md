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

### GitHub Pages

Gra jest statyczna (dane świata to pliki z `public/`), a build ma względne ścieżki
(`base: "./"`), więc działa także z podkatalogu, np. `https://<użytkownik>.github.io/<repo>/`.
Workflow `.github/workflows/pages.yml` po każdym pushu na `graphics-overhaul` (lub `main`) uruchamia testy, buduje grę
z `VITE_STATIC=1` i publikuje `dist`. Wystarczy w repozytorium ustawić
Settings → Pages → Source: „GitHub Actions”. Wersja statyczna nie ma edytora plików OSM
(potrzebuje API serwera Express).

## Konfiguracja

Niemal wszystkie liczby i listy sterujące grą są w `public/config/game.json`. Gra czyta
plik przy starcie (w buildzie: `dist/config/game.json`, więc wystarczy przeładować stronę;
po zmianie pliku w `public/` uruchom ponownie `npm.cmd run build`). Sekcje:

| Sekcja | Co ustawia |
| --- | --- |
| `car` | model jazdy, zawieszenie, opony, wymiary; `maxClimb`/`maxStep` — najbardziej strome podjazdy i najwyższe stopnie, które auto pokona |
| `camera`, `freeCamera`, `walker` | kamera pościgowa (odległości, widok z maski, `speedFov`), wolna kamera, chodzenie (prędkości, skok, grawitacja, wygląd postaci, kamera) |
| `gameplay` | pętla fizyki (`physicsRate`, `gravity`), wsiadanie/wysiadanie, poszerzanie widoku z prędkością |
| `graphics` | zasięg, presety jakości, godzina startu, poranna mgła |
| `environment` | szerokość geograficzna i deklinacja słońca, kolory nieba, stany pogody, światła, cienie, deszcz |
| `postprocessing`, `streaming`, `foliage`, `grass` | GTAO i bloom, wczytywanie kafelków i odległości LOD, drzewa, trawa i kwiaty |
| `minimap` | zasięg, rozmiar strzałki, `style` — kolory i rodzaje dróg na minimapie |
| `settings` | domyślne wartości (i opcjonalnie `min`, `max`, `step`, `options`) dowolnej opcji z panelu „Ustawienia”, np. `"trafficDensity": { "default": 0.5 }` |
| `life`, `lifeNetwork`, `vehicles`, `humans`, `wildlife` | ruch uliczny, parkowanie, przechodnie, natężenie w ciągu doby, klasy dróg i chodników, lakiery aut, ubrania ludzi, ptaki i kaczki |
| `world`, `buildings` | style i kolory dróg i terenów, tekstury użytków (`areaTextures`), przypisanie typów OSM, mosty, przejścia pod drogą, rowy, płoty i ogrody, palety budynków |
| `terrain`, `roadNetwork`, `roadside` | wygładzanie terenu przy nasypach, mikrorzeźba gruntu (`terrain.relief`), promienie łuków krawężników, typy dróg z barierami |

Kolory zapisuje się jako `"#rrggbb"`, zbiory typów OSM jako listy. Klucze pominięte w pliku
przyjmują wartości z kodu, więc wystarczy podać tylko to, co się zmienia. Stałe są zebrane w
`client/tuning.js` (`tunable(...)`); ten sam `game.json` stosuje wątek główny i worker kafelków,
więc kafelki zawsze do siebie pasują. Po dodaniu nowej stałej w kodzie `npm.cmd run sync-config`
dopisuje do `game.json` brakujące klucze z wartościami domyślnymi (istniejących nie zmienia), a
test `tests/config.test.js` pilnuje, by niczego nie brakowało.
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
oraz pogodę (bezchmurnie, pochmurno, deszcz, mgła) i porę roku (wiosna, lato, jesień, zima
albo „według daty”). Pora roku zmienia kolor trawy, liści (dęby żółkną i brązowieją jesienią,
sosny zostają zielone), uprawy na polach i kwitnienie łąk; zimą śnieg pokrywa trawniki,
pola, dachy i korony drzew, a na jezdniach zostaje tylko trochę błota pośniegowego.
Wybory są zapamiętywane w przeglądarce.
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
- `E` — wysiądź z auta (po zatrzymaniu) / wsiądź (z odległości do 4 m)
- `F` — wolna kamera i powrót

Pieszo: `WASD` — chodzenie (względem kamery), `Shift` — bieg, `Spacja` — skok, mysz — rozglądanie
(kliknij widok, aby przechwycić kursor), `Scroll` — odległość kamery.

### Tryb pieszy

Postać (`client/onFoot.js`) to kinematyczna kapsuła Rapiera poruszana kontrolerem postaci: ślizga
się po ścianach budynków, płotach, balustradach i autach (jadących i zaparkowanych), ale — jak
samochód — nie zderza się z gruntem, tylko stoi na `surfaceHeight` (teren lub pomost w zasięgu
stopnia 0,5 m), spada z krawędzi i nie wchodzi do wody. Kamera zza ramienia jest przysuwana
przed ściany między głową a kamerą (promień Rapiera). Wysiada się po stronie kierowcy (lewej).
Ta sama postać i animacja co przechodnie (`client/humans.js`).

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
- `bridge=*` + `layer=*` — mosty i wiadukty na osobnych poziomach; `tunnel=*` — tunele i przejścia
  pod drogą nie są rysowane, ale nasyp nad nimi jest odtwarzany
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

Detale generowane (`client/roadsideDetails.js`):

- **Bariery energochłonne** — stalowe bariery z profilem W na słupkach co 2 m stoją w pasie
  dzielącym dróg dwujezdniowych (dwie jednokierunkowe jezdnie drogi głównej w przeciwnych
  kierunkach, przynajmniej jedna z dwoma pasami). Pas dzielący jest wyznaczany z pola jezdni
  (od krawędzi jednej jezdni do drugiej); bariera biegnie jego środkiem, gdy ma co najmniej
  1,2 m szerokości, kończy się przed skrzyżowaniami i przejazdami, a na ostatnich 4 m schodzi
  do ziemi. Tak samo rysowane są bariery z OSM (`barrier=guard_rail`).
- **Ogrodzenia działek** — wolnostojące domy (35–400 m², poza terenami usługowymi,
  przemysłowymi, parkami itp.; budynki stykające się z sąsiednimi pomijamy) dostają działkę:
  prostokąt wokół domu poszerzony o 7 m, przycięty w połowie odległości do sąsiednich domów
  oraz 2 m za krawędzią jezdni od ulicy (lub w linii fasady, gdy dom stoi przy ulicy).
  Od ulicy stoi płot ze sztachet albo panel stalowy na betonowej podmurówce ze słupkami
  i z bramą wjazdową obok domu, z pozostałych stron siatka. Wspólna granica dwóch działek
  ma jeden płot. Ogrodzenie przerywa się na wjazdach, ścieżkach, budynkach, istniejących
  barierach z OSM i w parkach.
- **Ogrody** — od bramy do boku domu prowadzi wjazd z kostki; za domem bywają grządki
  warzywne, suszarka na pranie i 1–3 niewielkie drzewa owocowe.
- **Pola** — każde pole (`landuse=farmland`) dostaje stałą uprawę: zboże, rzepak, kukurydzę,
  okopowe/zaorane pole albo łąkę kośną. Shader `field` rysuje rzędy wzdłuż najdłuższego boku
  pola, ścieżki technologiczne co 18 m i plamy; kolory zmieniają się z porą roku. Wzdłuż
  granic pól biegną 2,2 m miedze z dziką trawą, na których co jakiś czas rośnie samotne drzewo.
- **Trawa** — `grassAt` określa, jak dzika jest trawa: trawniki w mieście i parki są koszone,
  duże łąki, miedze, pobocza dróg wiejskich i polany w lasach mają wysoką trawę z polnymi
  kwiatami (maki, rumianki, chabry, jaskry, koniczyna), kwitnącymi wiosną i latem.
- **Pobocza dróg wiejskich** — wzdłuż krawędzi bez krawężnika, wśród pól, łąk i lasów, biegnie
  wykopany rów (0,9 m koszonego pobocza, skarpy, 0,9 m płaskiego dna 0,5 m pod terenem); jego
  końce łagodnie wychodzą do poziomu terenu, a przy skrzyżowaniach i wjazdach rów kończy się
  betonowym przepustem. Rów jest prawdziwą geometrią z testem głębokości; pas tylko-głębokości
  (`ditchMask`) po obu stronach sprawia, że bliższa skarpa zasłania dno, choć malowane warstwy
  terenu same głębokości nie zapisują. Drogi
  wojewódzkie, powiatowe i gminne poza zabudową mają co 50 m słupki prowadzące U-1a
  (z czerwonym odblaskiem po prawej, białymi po lewej stronie).
- **Lasy i stawy** — na skraju lasu rosną niższe, młodsze drzewa, a w głębi większych lasów
  zdarzają się trawiaste polany; stawy i zbiorniki mają błotnisty brzeg. Żadne drzewo nie rośnie
  w wodzie: drzewa z OSM muszą stać na suchym lądzie, a generowane (las nad stawem, parki,
  ogrody) trzymają się `world.treeWaterClearance` (1,5 m) od stawów i koryt rzek.
- **Naturalne granice** — krawędzie lasów, łąk, mokradeł, wód, sadów i parków nie biegną prosto
  wzdłuż odcinków OSM, tylko falują (`world.areaEdgeWarp`, do ~2,4 m dla lasu): kontur jest
  dzielony co ~3,5 m i przesuwany gładkim polem szumu (`edgeWarpOffset`) zależnym tylko od
  położenia, więc wspólne krawędzie kawałków z sąsiednich kafli pasują do siebie, a kontur się
  nie przecina. Małe wielokąty (poniżej ~30 m) falują słabiej. Błotnisty brzeg, trawa (`grassAt`)
  i test wody idą za konturem po deformacji. Pola i zabudowa zostają proste.
- **Postrzępione przejścia** — las, łąka, mokradło, park, sad, cmentarz, ogródki działkowe,
  tereny rekreacyjne, podwórza gospodarskie i budowy mają wokół konturu (i do środka dziur, np.
  polan) pas `world.areaEdgeFringe` (1,5–3,5 m) z atrybutem `fringe` (0 na krawędzi → 1 na
  zewnątrz). Shadery `ground` i `wet` (`addFringe`) odrzucają w nim fragmenty według szumu
  kęp (`groundLook.fringeClump`, ~2,6 m), więc teren „rozłazi się" plamami w sąsiada zamiast
  kończyć się linią. Działa przez `discard`, bez przezroczystości, więc stała kolejność
  warstw (`GROUND_ORDER`) zostaje: widać tylko plamy terenu wyżej w kolejności.
- **Zróżnicowanie ziemi** — shader `ground` (teren kafla, trawniki, las, łąki) i kępy trawy
  mają wspólny dryf barwy w skali 150–400 m (`pszGroundMacroTint`: przesuszone, żółtawe
  połacie obok wilgotnych, ciemnozielonych, miejscami chłodniejszy odcień) oraz plamy
  odsłoniętej ziemi (5–15 m), częstsze na suchych połaciach. Siłę ustawia `groundLook`
  (`macroVariation`, `bareEarth`) przez uniform `uGroundLook`.
- **Trzciny i krzewy** (`wildPlants.js`, tylko kafle w szczegółach) — trzciny w kępach wzdłuż
  rysowanego brzegu stawów (od brzegu do ~1,8 m w wodę), wzdłuż obu brzegów rzek i rowów oraz
  na mokradłach; część kęp ma kolby pałki. Krzewy: okrajek tuż za krawędzią lasu (tam, gdzie
  rośnie trawa, nie na drogach ani uprawach), mniejszy podszyt w lesie do 14 m od skraju,
  pojedyncze grupki na miedzach i krzaki nad rzekami. Kępy wyznacza szum zależny tylko od
  położenia, punkty leżą na siatce świata albo na krawędziach liczonych zawsze od tego samego
  końca, więc kafle się zgadzają. Gęstość, rozmiary i kolory: sekcja `wildPlants`. Oba
  kołyszą się na wietrze i zmieniają barwę z porą roku (shader `crownWind`).
- **Drobne przedmioty** (`props.js`, ustawienia `props`) — przy bramie posesji 1–3 pojemniki
  na odpady (zmieszane, plastik, papier, bio, szkło) i skrzynka na listy od strony ulicy; przy
  części domów drewutnia z daszkiem przy ścianie i ławka w ogrodzie. Na części łąk kośnych
  okrągłe bele (słoma albo owinięte białą folią) w krótkich rzędach wzdłuż kierunku koszenia,
  wzdłuż alejek w parkach, na cmentarzach i placach ławki zwrócone do alejki (co druga z
  koszem), a na skraju lasu od strony pól i łąk, z dala od dróg i zabudowań, ambony myśliwskie.
  Każdy rodzaj to jedna instancjonowana siatka z kolorami wierzchołków na kafel.

### Rzeźba terenu

Wysokości pochodzą z Numerycznego Modelu Terenu GUGiK (NMT z lotniczego skanowania
laserowego: grunt bez drzew i budynków), pobranego przez usługę WCS geoportalu:

```powershell
npm run fetch-terrain
```

Skrypt (`scripts/fetch-terrain.mjs`) pobiera obszar mapy z marginesem w kawałkach 6 × 6 km
z rozdzielczością 10 m w układzie EPSG:2180 (pamięć podręczna w `.terrain-cache/`, ok. 32 MB),
skleja je i przepróbkowuje do siatki 10 m w lokalnym układzie gry. Wynik to
`public/world-data/terrain.json` (opis siatki) i `terrain.bin` (Int16, centymetry względem
wysokości terenu w punkcie początkowym mapy). Wokół mostów, tuneli i łącznic węzłów
(`*_link`), gdzie nasypy i wykopy są węższe niż 10 m, skrypt pobiera dodatkowo wycinki NMT
o rozdzielczości 1 m i zapisuje je w `terrain-detail.bin` (wycinki przechodzą w siatkę 10 m
na pasie 12 m przy krawędzi). Dla węzła w Tychach: `terrain.bin` 1,9 MB, `terrain-detail.bin`
4,7 MB (10 wycinków). Dane GUGiK są udostępniane bezpłatnie
(art. 40a ustawy Prawo geodezyjne i kartograficzne). Bez tych plików świat jest płaski.
Poza drobną mikrorzeźbą (niżej) nic nie jest dodawane sztucznie — wzniesienia poza danymi NMT
(np. Beskidy) nie istnieją.

- Każdy kafelek ma własną siatkę terenu co 4 m (co 2 m tam, gdzie są wycinki 1 m; 8 m przy
  wyłączonej mikrorzeźbie) i kolizję typu heightfield w Rapierze (w grupie „grunt”, której
  samochód nie dotyka — patrz „Model jazdy”); poza kafelkami leży zgrubna siatka co 64 m.
- **Mikrorzeźba gruntu** (`terrain.relief` w `game.json`, `groundRelief` w
  `client/terrain.js`, `reliefAt` w `client/world.js`): na model NMT nakładane są łagodne
  garby i niecki (szum wartości z trzech oktaw o długości fali 31, 13 i 6 m, do ±0,35 m).
  Wygasają przy drogach, ścieżkach, torach i ciekach (do 2,5 m od krawędzi płasko, potem
  narastają na 6 m) i nie ma ich na utwardzonych terenach (parkingi, place, tereny handlowe
  i przemysłowe, budowy, podwórza gospodarstw, place zabaw), więc jezdnie, chodniki i
  parkingi zostają gładkie. Zależą tylko od danych globalnych, więc kafelki się zszywają.
  Siatka terenu kafelka i naturalne warstwy gruntu (trawniki, pola, lasy, zabudowa) są
  dzielone co najwyżej co 4 m i przesuwane o mikrorzeźbę, z normalnymi z jej spadku; drzewa,
  trawa GPU, płoty i działki stoją na niej, a `surfaceHeight` (auto poza drogą, postać,
  życie) też ją uwzględnia. Drobniejsze nierówności, których nie niesie geometria, rysują
  shadery: `ground` pochyla normalne według szumu (`bump`), a `field` — bruzdy i redliny w
  poprzek rzędów (`furrows`; najgłębsze na polach ornych i okopowych, w lecie zasłonięte przez
  zboże), zanikające, gdy stają się mniejsze niż piksel.
- Po zbudowaniu kafelka jego obiekty są „nakładane” na teren (`drapeTile`): płaskie warstwy
  (obszary, woda, jezdnie, oznakowanie) i niska geometria są dzielone na krótkie odcinki
  i przesuwane wierzchołek po wierzchołku, a drzewa i drobne obiekty — o wysokość terenu
  w swoim położeniu. Zagospodarowanie terenu, woda, roślinność i działki leżą zawsze na
  gruncie; jezdnia wchodzi na pomost tylko na samym moście, a nie tam, gdzie przechodzi
  pod nim.
- Budynki stoją poziomo: podłoga na wysokości najwyższego narożnika, a od strony spadku
  widać cokół sięgający do gruntu (również w kolizjach).
- Malowane warstwy gruntu nie zapisują głębokości, ale testują ją względem kopii terenu
  obniżonej o 0,8 m, rysowanej najpierw (`terrainDepthMesh`) — wzniesienie zasłania więc
  to, co leży za nim.
- Mosty i wiadukty (`bridge=*` w OSM) nie są w NMT, który pod nimi schodzi do drogi lub rzeki
  (`bridgeDecks` w `client/world.js`, `deckProfile` w `client/terrain.js`):
  - Odcinki jednego wiaduktu (OSM dzieli je na wiele dróg) tworzą łańcuch: wysokości połączeń
    wewnątrz są interpolowane wzdłuż łańcucha.
  - Końce łańcucha nie biorą wysokości z NMT w samym węźle (tam model ma dół po usuniętym
    przyczółku), tylko z przedłużenia niwelety drogi dojazdowej, dopasowanej 8–24 m przed
    mostem (`bridgeApproaches`). Dojazd jest do tej wysokości nasypywany, więc droga
    przechodzi w pomost bez uskoku.
  - Pomost biegnie prosto między końcami i jest podnoszony łukiem pionowym tak, by zachować
    skrajnię nad tym, co przecina: droga 4,7 m, ścieżka 2,6 m, droga polna 3,5 m, kolej 6 m,
    woda 1 m (plus grubość płyty). Niższe poziomy liczone są najpierw, więc wiadukt nad
    wiaduktem omija pomost pod sobą. Łuk nie może być stromszy niż 8 % (kolej 3 %, ścieżki
    12 %). Gdy jeden łuk nie wystarcza (skrzyżowanie blisko końca mostu, krótki pomost),
    pomost wznosi się od obu końców z największym dopuszczalnym pochyleniem do poziomego
    odcinka nad przecinaną drogą, z zaokrąglonymi załomami.
  - Gdy i tak brakuje miejsca na najmniejszą skrajnię (droga 3,4 m, kolej 4,8 m), droga
    pod spodem jest obniżana w wykop (`clearanceCuttings`) z łagodnymi (≤ 7 %) zjazdami,
    ale tylko na odcinku bez skrzyżowań — drogi dochodzące muszą trafić na jej wysokość.
  - Grunt pod pomostem jest obniżany co najmniej pod spód płyty, żeby resztki nasypu z NMT
    nie przebijały jezdni; obniżenie łagodnie wygasa 4 m za krawędzią pomostu, więc droga
    przechodząca pod spodem nie ma progu. Nasyp dojazdu zaczyna się na końcu mostu i nie
    sięga pod pomost.
  - Każdy poziom (`layer`) ma własną sieć jezdni z oznakowaniem, więc droga pod wiaduktem
    i wiadukt nad nią są osobnymi nawierzchniami.
  - Konstrukcja (`addBridges`): płyta 0,6–1,4 m zależnie od rodzaju drogi, gzyms ze stalową
    balustradą (mosty drogowe i kładki) albo dźwigary (kolejowe), bariery energochłonne na
    drogach głównych, przyczółki tam, gdzie zaczyna się prześwit, filary z oczepem co
    najwyżej co 32 m (przesuwane tak, by nie stały na jezdni, torach ani w wodzie), a także
    kolizja pomostu (grunt) i balustrad (ściany). Tam, gdzie do wiaduktu dołącza inna jezdnia
    tego samego poziomu, krawędź pomostu leży na tamtej jezdni: nie ma tam gzymsu,
    balustrady, bariery ani ściany kolizji. Pomost ma własną warstwę głębokości, więc spód
    płyty nie przebija przez nawierzchnię.
- Przejścia pod drogą (`tunnel=*`) to w NMT doły: model usuwa także krótkie wiadukty, więc
  droga nad przejazdem wpadałaby w kilkumetrową dziurę. Krótkie tunele (do 120 m), nad
  którymi któraś droga przechodzi przez taki dół, są otwierane (`openUnderpasses`): odcinek
  drogi nad dołem staje się mostem (warstwa 1), a tunel zwykłą drogą pod nim — można nim
  przejechać. Pozostałe tunele nie są rysowane, a nad nimi `underpassFills` odtwarza nasyp —
  koronę o szerokości jezdni między krawędziami dołu i skarpy 6 m po bokach.
- Kamera trzyma się co najmniej 0,8 m nad gruntem.

### Model jazdy i kolizje

- Samochód nie stoi na kolizjach terenu ani pomostów, tylko na wysokości powierzchni
  (`surfaceHeight`) pod czterema kołami, przez tłumione zawieszenie (≈ 1,6 Hz). Pudło kolizji
  zaczyna się 0,3 m nad jezdnią, więc nie zahacza o krawędzie trójkątów terenu, styki pomostu
  z drogą, krawężniki ani nierówności.
- Spośród pomostów brany jest najwyższy nie wyżej niż 0,6 m nad kołami: auto na wiadukcie
  jedzie po pomoście, auto pod nim — po drodze.
- Nachylenie pod kołami ciągnie auto w dół zbocza (bez wciśniętych pedałów auto stoi —
  auto hold); nad ostrym grzbietem koła tracą kontakt i opony przestają działać do lądowania.
- Teren stromszy niż 70 % albo próg wyższy niż 0,45 m w kierunku jazdy zatrzymuje auto jak
  ściana (skarpa, mur oporowy, krawędź pomostu).
- Zderzenia: tylko ściany — budynki z cokołami, wieże i balustrady mostów (grupy kolizji
  Rapiera, `GROUND_COLLISION_GROUPS` / `CAR_COLLISION_GROUPS` w `client/car.js`).
- Pochylenie widocznego auta wynika z wysokości pod czterema kołami.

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
okna, ramy i parapety rysuje shader fasady (patrz „Grafika”). Wszystkie drzewa — oznaczone
w OSM i generowane w lasach, parkach, sadach i wzdłuż ulic — używają modeli dębu i sosny
(`models/trees/oak.glb`, `models/trees/pine.glb`), instancjonowanych i z daleka zastępowanych
kartami impostor.
Jezdnie (`client/roadNetwork.js`) to jedno pole odległości całej sieci dróg: każda droga
to łańcuch kapsuł o szerokości płynnie wyrównywanej do drogi, w którą przechodzi, a w każdym
węźle, gdzie krawędzie dwóch jezdni schodzą się pod kątem (wloty skrzyżowań, łączenia dróg,
ostre zakręty), dochodzi kołowy łuk krawężnika o promieniu zależnym od klasy dróg (9 m dla
głównych, 7 m dla powiatowych, 5 m dla osiedlowych, 3 m dla dojazdowych). Nawierzchnia
i krawężniki są wycinane z tego samego konturu (marching squares na wspólnej siatce 0,5 m),
więc zawsze się pokrywają: skrzyżowania dowolnego kształtu, zespoły bliskich węzłów (jezdnie
rozdzielone z wysepkami), zmiany szerokości i granice kafelków nie wymagają przypadków
szczególnych. Tam, gdzie jezdnie się nakładają, widać nawierzchnię drogi wyższej klasy.
Chodniki są odsuwane od jezdni, a ich fragmenty wchodzące w obrys jezdni są odcinane według
tego samego pola. Na drogach gruntowych i szutrowych krawężników nie ma. W parkach,
terenach zielonych i parkingach chodniki pozostają płaskie, a krawężniki nie są rysowane
wzdłuż tych obszarów; w tych miejscach ścieżki są nieco szersze, jaśniejsze i renderowane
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
  drugą, obróconą próbką i dużymi plamami suchej i soczystej trawy), asfalt z pęknięciami, kostka brukowa, żwir, tynk, dachówka, siatka ogrodzeniowa;
  UV w metrach, kolory z tagów OSM barwią tekstury. Ścieżki mają teksturę według
  nawierzchni: asfalt (`surface=asphalt`, nieoznaczone drogi rowerowe), kostkę (chodniki,
  nawierzchnie utwardzone) albo żwir (reszta, w tym nieoznaczone ścieżki polne i leśne).
  Użytki bez trawnika dostają zestaw z `world.areaTextures`: parkingi i tereny przemysłowe
  asfalt, place i tereny handlowe kostkę, budowy, podwórza, place zabaw i rabaty żwir, mokradła
  trawnik; torowisko i podsypka — żwir.
- **Beton i kamień** (shader `concrete`): krawężniki, cokoły ogrodzeń, słupki, schodki przed
  drzwiami, obrzeża rabat, mury (`barrier=wall`, mury obronne, oporowe) i konstrukcje mostów
  mają ziarno, zacieki i zabrudzenia liczone w przestrzeni świata (bez UV), ciemnieją w
  deszczu i bieleją od śniegu.
- **Budynki** (`client/buildingStyle.js`, shader `building` w `client/materialShaders.js`):
  każdy budynek dostaje archetyp (dom, kamienica, blok, pawilon handlowy, hala, budynek
  publiczny, garaż/szopa) i deterministyczny styl z ziarna swojego id: materiał elewacji
  (tynk, cegła, drewno, wielka płyta, blacha), kolor ścian i akcentów, kolor stolarki,
  ornament (gzymsy i boniowanie, pasy klatek schodowych, pasy podokienne, narożniki), typ i
  rozstaw okien, wysokość kondygnacji, pokrycie dachu (dachówka, blacha, papa, żwir), drzwi,
  kominy, panele słoneczne, balkony, witryny i bramy przejazdowe. Kamienice w zwartej
  zabudowie starego miasta rozpoznajemy po liczbie wysokich sąsiadów. Kolory i materiały z
  tagów OSM (`building:colour`, `roof:colour`, `*:material`) mają pierwszeństwo.
  Okna, ramy, szprosy, parapety, wzory cegły i desek rysuje shader, z pokojami za szybą
  (interior mapping: ściany, podłoga, meble, zasłony i rolety), które nocą się świecą;
  drobne wzory z odległością przechodzą w średni kolor zamiast migotać. Geometria dokłada
  kalenice, czapy kominów, daszki nad drzwiami, markizy w paski i balkony zgodne z siatką okien.
- **Roślinność** (`client/foliage.js`, `client/grassField.js`): kafelki przysyłają tylko dane
  drzew (położenie, skala, obrót, odcień), a system drzew rysuje je w kilku wywołaniach:
  bliskie drzewa (do ok. 190 m) jako kołyszące się modele GLB, odrzucane poza kadrem co
  klatkę, a wszystkie dalsze jako impostory. Atlasy impostorów (12 kątów) są wypalane przy
  starcie razem z atlasem normalnych (`client/treeImpostors.js`), więc dalekie drzewa są
  oświetlone tak jak modele; sąsiednie klatki atlasu przenikają się przy obrocie kamery,
  a przezroczystość zachowuje pokrycie w mipmapach (lasy z daleka nie rzedną). Do mapy
  cieni trafiają tylko drzewa, których cień może paść w okolicy auta (osobna warstwa), z tym
  samym kołysaniem co modele. Gęsta trawa GPU rośnie w promieniu ~50 m od auta: każda kępka ma
  kolor trawnika pod nią (tekstura × odcień użytku) i jego plamy suchej i soczystej trawy,
  rzednie ku krawędzi zamiast się urywać, a wiatr przechodzi po łąkach falami. Nowe komórki
  trawy powstają w małym budżecie czasu na klatkę, więc jazda nie przycina. Żywopłoty
  (`barrier=hedge`) to rzędy krzewów.
- **Woda** (shader `water` w `client/materialShaders.js`, `makeWaterMaterial` w `client/world.js`):
  gładki dielektryk odbijający niebo z mapy otoczenia (Fresnel: z góry ciemna toń, pod kątem
  lustro), fale jako suma fal sinusoidalnych z dyspersją głębokowodną (ω² = g·k), zanikające,
  gdy są mniejsze niż kilka pikseli (bez migotania z daleka), podmuchy wiatru, kręgi od kropli
  w deszczu i lód ze śniegiem zimą (`uSnow`). Rzeki (`waterway`) mają UV wzdłuż nurtu: fale
  płyną z biegiem rzeki, wolniej przy brzegach, a płycizny przy brzegach są jaśniejsze.
- **Detale OSM**: słupki (`barrier=bollard`), hydranty, szyldy sklepów z nazwą z OSM
  (tekstura generowana w workerze), ogrodzenia z siatki ze słupkami, znak D-15 przy
  przystankach i wieże zamku w Pszczynie (`historic=castle`).

## Życie w świecie

Wokół gracza (auto, postać albo wolna kamera) żyje miasto — wszystko w wątku głównym,
pojawia się poza kadrem i znika w oddali (`client/life.js`, `client/wildlife.js`):

- **Ruch uliczny** — auta jeżdżą po grafie dróg z OSM (`client/lifeNetwork.js`: drogi dzielone
  w węzłach wspólnych, jednokierunkowe tylko zgodnie z kierunkiem) prawym pasem, z prędkością
  z `maxspeed` lub klasy drogi, zwalniają przed łukami i zakrętami (krzywe Béziera na
  skrzyżowaniach), trzymają odstęp od poprzedzającego auta, auta gracza, postaci i przechodniów,
  ustępują drodze wyższej klasy i z prawej (zasada prawej ręki; zakleszczenie rozwiązuje się po
  kilku sekundach). Natężenie zależy od pory dnia (szczyty rano i po południu, mało nocą).
  Nocą i w deszczu świecą reflektory, przy hamowaniu i postoju — światła stop. Blisko gracza
  auta mają kinematyczne kolizje.
- **Zaparkowane auta** — przy ulicach osiedlowych, w strefach zamieszkania i na drogach
  w zabudowie (do połowy na chodniku, poza skrzyżowaniami i wjazdami) oraz w rzędach na
  parkingach z OSM (`landuse=parking`, poza alejkami). Nie parkują na mostach, na ulicach
  węższych niż 4,5 m (do 7 m tylko po jednej, stałej stronie), w promieniu 6 m od przejść
  (chodnik przecinający ulicę), przy wodzie ani obok parków, lasów, pól, cmentarzy, placów
  zabaw i podobnych terenów (`life.parked` w `game.json`). Rozmieszczenie jest
  deterministyczne; miejsca kolidujące ze ścianami (budynki, płoty) są pomijane. Mają stałe
  kolizje. `pszczyna.life.debugParked()` podaje m.in. liczbę odrzuconych miejsc według
  powodu.
- **Przechodnie** — chodzą po chodnikach, ścieżkach, deptakach i poboczach ulic, przystają,
  przechodzą przez jezdnie na skrzyżowaniach (auta się przed nimi zatrzymują) i uskakują przed
  nadjeżdżającym autem gracza. Chodnikiem przy ulicy chodzą tylko po tej stronie, która leży
  w zabudowie (teren mieszkaniowy, usługowy, park itp. w zasięgu 6–25 m), nie nad wodą, nie
  na moście i nie tam, gdzie obok biegnie osobny chodnik z OSM; strona, na której ktoś wszedł
  w ścianę, jest wyłączana. Ścieżki i drogi rowerowe poza zabudową mają mniejszą wagę, polne
  drogi żadnej (`life.pedestrians.remoteWeight`). Liczba ludzi zależy od długości dostępnych
  chodników w promieniu (jedna osoba na ok. 110 m ważonej długości), więc na wsi jest ich
  mniej niż w centrum. Ubrania, karnacja, włosy i wzrost są losowe; mniej ludzi nocą
  i w deszczu.
- **Ptaki i kaczki** — stada ptaków krążą nad okolicą za dnia; krzyżówki (kaczory i kaczki)
  pływają po stawach (z pominięciem wysp), a zimą, gdy stawy zamarzają, ich nie ma.

Auta NPC to model `yellow-cab.glb` bez koguta, z lakierem w kolorach typowych dla polskich dróg,
rysowane jednym `InstancedMesh` (`client/vehicles.js`); ludzie, ptaki i kaczki również.
Gęstość ustawia się w **Ustawienia → Świat → Życie**. W konsoli: `pszczyna.life.stats()`,
`pszczyna.wildlife.stats()`.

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

GTAO rysuje własny przebieg normalnych i głębi kamerą o bliskiej płaszczyźnie odcięcia
(320 m — dalej promień AO jest mniejszy od piksela) i pomija obiekty mniejsze niż kilka
pikseli oraz kępki trawy. Zgrubny teren całej mapy rysuje się tylko tam, gdzie nie ma terenu
wczytanego kafelka (bufor szablonu), zamiast leżeć pod nim jako niewidoczna warstwa.

Wszystkie budynki kafelka (ściany, dachy, cokoły, kominy, wieże) mają jeden wspólny materiał
i łączą się w jedną siatkę na fragment kafelka, a drobne detale (drzwi, balkony, markizy) w
drugą, ukrywaną w dalszych kafelkach — o ok. 150 wywołań rysowania mniej w centrum miasta.
Rodzaj powierzchni i parametry fasady jadą w atrybutach wierzchołków, a do shadera
fragmentów trafiają spakowane w trzy wektory (interpolacja varyingów to na zintegrowanych GPU
główny koszt). Złączona geometria jest indeksowana (wspólne narożniki są spawane), a panele
balustrad i płyty balkonów nie mają niewidocznych ścian.
Kolizje budynków są łączone w jedną siatkę na kafelek. Presety ograniczają rozdzielczość
renderowania i koszt cieni; mapa cieni odświeża się co kilka klatek, a drzewa nie rzucają
osobnych cieni.

LOD kafelków: obiekty oznaczone jako detale (krawężniki, oznakowanie, meble uliczne, POI,
szyldy, ogrodzenia, żywopłoty, kępki trawy) są ukrywane w kafelkach dalszych niż ok. 460 m
(z histerezą). Modele GLB mogą zawierać tekstury KTX2/Basis — transkoder leży w
`public/basis/` i jest podłączony zarówno w wątku głównym, jak i w workerze.

Dane: © OpenStreetMap contributors, licencja ODbL.
