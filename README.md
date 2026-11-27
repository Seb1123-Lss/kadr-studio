# Kadr Studio

Polska pracownia do produkcji krótkich filmów. Otwórz **START.cmd**. Czat, płótno i inspektor są dostępne pod [adresem studia](http://127.0.0.1:7877), a narzędzia obrazu, ruchu, głosu i montażu pod [adresem edytora](http://127.0.0.1:7876). Serwery nasłuchują na tym komputerze. Możesz zamknąć kartę podczas renderu i później wrócić do kolejki.

## Pierwszy film

1. Wpisz w czacie „Zrób 15-sekundową reklamę butów sportowych na TikToka”. Aby użyć konkretnego produktu, dodaj jego zdjęcie. W edytorze możesz ustawić format, liczbę scen, czas i ziarno.
2. Otwórz wygenerowany storyboard. Obejrzyj podglądy, popraw obraz i tekst lektora w poszczególnych ujęciach. Zmień kolejność strzałkami. Zapisany plan JSON można ponownie wczytać.
3. Wyeksportuj film. Studio zapisuje MP4 H.264, klipy poszczególnych scen, storyboard, wspólną referencję i plan. Przy włączonych napisach dostaniesz również SRT i VTT. Własny głos lub muzykę możesz wczytać z pliku.
4. Wpisz „Zmień tło w 2. scenie na las” i uruchom kolejny eksport. Nowe zadanie zachowa poprzednią wersję filmu. Przy tych samych ustawieniach studio odczytuje gotowe ujęcia z pamięci podręcznej.

## Narzędzia

| Pracownia | Co robi profil lokalny |
|---|---|
| Obraz | SDXS-512-DreamShaper w ONNX na CPU tworzy obraz z tekstu. Edytor łączy dwie referencje, przenosi styl, regeneruje obszar wskazany maską i rozszerza kadr. W masce biały obszar podlega zmianie. Wybranie proporcji wyjściowych przycina obraz z natywnego kadru modelu. |
| Wideo | Tryb kamery animuje pojedynczy kadr lub przechodzi między wskazanym początkiem i końcem. RIFE oblicza ruch pośredni między klatkami kluczowymi. Przy braku klatek SDXS może je wygenerować. Najazd, odjazd i panoramę wybierasz w ustawieniach. LTX-Video i Wan mają osobne adaptery ComfyUI. |
| Ruch postaci | BlazePose śledzi stawy w nagraniu i porusza wyodrębnioną postacią 2D. Najczytelniejsze wejście to jedna osoba i widoczne kończyny. Profil pracuje do 30 s przy 12 kl./s. Obrót bokiem oraz zakrywanie kończyn mogą zniekształcać sylwetkę. |
| Awatar i głos | YuNet lokalizuje twarz, EDTalk animuje usta z audio. Źródłem jest polski głos Piper lub własne nagranie. Głos można też zapisać jako WAV lub domiksować do wideo. |
| Reżyser | Lokalny model GGUF przygotowuje scenopis. Kontrola redakcyjna sprawdza format, powtarzające się ujęcia i długość dialogów. Plan zapisuje użyty tryb, w tym przejście na reguły. W profilu CPU studio przygotowuje dźwięk równolegle z kolejnymi ujęciami, po czym FFmpeg składa całość. |

Każdy projekt ma jedną bazową referencję. Zmiana siły edycji, kąta widzenia lub silnika wpływa na zgodność postaci i produktu. Wybierz źródło ujęcia z referencji, gdy chcesz zachować dokładny wzór produktu. Pomiędzy scenami możesz przełączać animację kamery, RIFE i silniki generatywne. Krótkie lokalne próby i pliki porównawcze znajdziesz w katalogu **Przyklady** obok projektu.

## Stanowisko i dane

Sprawdzono Windows 11 Pro, Intel Core i5-9400F, 16 GB RAM oraz RTX 2060 SUPER z 8192 MiB VRAM. Przed przygotowaniem stanowiska dysk D: miał około 1,16 TB wolnego miejsca. Sprawdzono zapis jako zwykły użytkownik. Istniejący edytor i jego biblioteka znajdują się w D:\LumaForge. Odczytano jego kod obsługi multimediów, głosu i ComfyUI. Kadr używa osobnego serwera i kolejki oraz może korzystać z tych samych lokalnych modeli.

- **D:\KadrStudio\jobs** zawiera gotowe pliki i metrykę produkcji. **assets** przechowuje przesłane źródła, **shot-cache** umożliwia ponowny montaż, a **studio.sqlite** przechowuje stan kolejki. Zmienna KADR_DATA wskazuje alternatywną bibliotekę.
- **D:\KadrStudio\models** zawiera wagi. **web-runtime** zawiera produkcyjną wersję Next.js i jej zależności. Log podstawowego serwera powstaje w **logs\studio.log** po uruchomieniu przez START.cmd.
- Profil CPU oszczędza VRAM. Ma jedno aktywne zadanie produkcyjne i wykonuje duże etapy obrazu kolejno. Długość kolejki GPU należącej do ComfyUI jest niezależna od kolejki studia. Tryby LTX i Wan wymagają działającego lokalnego ComfyUI i właściwych wag. Bieżące testy tych adapterów opisuje raport.
- Zadanie oczekujące możesz anulować. Po przerwaniu procesu studio zachowuje kolejkę i oznacza rozpoczętą pracę jako przerwaną. Ponowienie lokalnego zadania tworzy osobny wynik. Odbiór znanego zadania fal używa istniejącego identyfikatora dostawcy.

## Konta, koszt i kopie

Internetowa wersja Next.js ma osobny panel logowania przez Supabase, saldo, limit liczby zleceń i prywatny zapis wyników. Udostępnia generowanie obrazu FLUX i pięciosekundowego wideo Kling z opisu. Studio pokazuje odpowiednio 4 lub 42 kredyty do akceptacji i rozlicza rezerwację w jednej transakcji. Informacje o migracji bazy, wycenie i odbiorze ukończonych zleceń zawiera [przewodnik wdrożenia](deploy/README.md). Zakres prób lokalnych opisuje [raport weryfikacji](verification.json).

Lokalna produkcja ma **0 zł opłat za API**. Energia elektryczna zależy od czasu pracy i taryfy. W testach użyto bezpłatnego pobierania wag i pakietów. Kod integracji zewnętrznych korzysta z kluczy procesu serwera. Przy zmianie konfiguracji uruchom serwer ponownie po zakończeniu kolejki. Wartości kluczy przechowuj poza katalogami projektu i eksportów.

| Opcjonalna usługa | Konfiguracja i jednostka kosztu |
|---|---|
| Plan GPT-4o | OPENAI_API_KEY. Przyjęte stawki to 2,50 USD za milion tokenów wejścia i 10 USD za milion tokenów wyjścia. Aplikacja wyświetla szacunek dla ograniczonej odpowiedzi i zapisuje dane rozliczeniowe zwrócone przez model. [Model i cennik](https://developers.openai.com/api/docs/models/gpt-4o) |
| FLUX i edycja maską | FAL_KEY. Wycena za jeden obraz uwzględnia zaokrąglenie w górę do megapiksela. Przyjęto odpowiednio 0,04 i 0,075 USD za MP. [FLUX Pro](https://fal.ai/models/fal-ai/flux-pro/v1.1) · [FLUX Inpainting](https://fal.ai/models/fal-ai/flux-general/inpainting) |
| Kling 3 Standard | Ten sam FAL_KEY. Model tekst → wideo lub klatka → wideo. Dla 5 s bez audio szacunek wynosi 0,42 USD przy 0,084 USD/s. Można zaktualizować stawkę przez KADR_KLING_USD_PER_SECOND. [Cennik modelu](https://fal.ai/models/fal-ai/kling-video/v3/standard/image-to-video) |
| Ruch twarzy i głos przez fal | FAL_KEY. KADR_PORTRAIT_ESTIMATE_USD przechowuje własny szacunek całego zadania LivePortrait. Dla głosu KADR_FAL_VOICE_USD_PER_1000 przechowuje stawkę za 1000 znaków. Nazwę głosu możesz podać w KADR_FAL_VOICE. [LivePortrait](https://fal.ai/models/fal-ai/live-portrait) · [ElevenLabs przez fal](https://fal.ai/models/fal-ai/elevenlabs/tts/multilingual-v2) |
| ElevenLabs bezpośrednio | ELEVENLABS_API_KEY, KADR_ELEVEN_VOICE_ID i KADR_ELEVEN_USD_PER_1000 według własnego planu. [Dokumentacja](https://elevenlabs.io/docs/api-reference/text-to-speech/convert) |
| Mówiące zdjęcie przez Sync | FAL_KEY i KADR_SYNC_USD_PER_SECOND. Przy własnym nagraniu koszt dotyczy synchronizacji. Gdy podasz tekst, dochodzi wycena ElevenLabs według KADR_FAL_VOICE_USD_PER_1000. Studio koduje portret jako wejściowy klip wideo. Limit czasu ustawiasz przed akceptacją. [Sync Lipsync 2](https://fal.ai/models/fal-ai/sync-lipsync/v2) |
| Prywatna kopia Supabase | KADR_SUPABASE_URL, KADR_SUPABASE_SERVICE_ROLE i KADR_SUPABASE_PRIVATE_BUCKET wskazują istniejący prywatny zasobnik. Kopia wymaga wyboru użytkownika. Limity i ceny przechowywania oraz transferu zależą od konta. [Supabase Storage](https://supabase.com/docs/guides/storage) |

Przed płatnym zadaniem edytor pokazuje dostawcę, zakres wysyłanych danych i wycenę w USD. Zmiana materiału lub ustawień wymaga nowej wyceny. Wycena jest szacunkiem według zapisanych stawek; ostateczna opłata pochodzi od dostawcy. Cenniki sprawdzono 27 listopada 2026. Nieukończone wysłanie płatnego zadania bez potwierdzenia sprawdź na swoim koncie dostawcy przed zleceniem następnego. Dostęp do OpenAI API oraz rozliczenie konta fal są osobne. Subskrypcja czatu w przeglądarce nie konfiguruje klucza aplikacji.

## Odtworzenie środowiska

SDXS DreamShaper ma warunki OpenRAIL++. Źródło wag EDTalk 256 podaje Apache-2.0, a karta użytego głosu Piper mc_speech wskazuje CC0 dla zbioru nagrań. Remotion ma własną licencję obejmującą m.in. bezpłatne użycie przez osoby fizyczne i część zespołów. Szczegóły dotyczące odtwarzacza są w [opisie interfejsu](web/README.md). [SDXS](https://huggingface.co/IDKiro/sdxs-512-dreamshaper) · [EDTalk 256](https://github.com/facefusion/facefusion/blob/master/facefusion/processors/modules/lip_syncer/core.py) · [Karta głosu](https://huggingface.co/rhasspy/piper-voices/blob/main/pl/pl_PL/mc_speech/medium/MODEL_CARD)

Dołączono kod i testy. Duże wagi oraz moduły Node pozostają w lokalnym profilu D:. Na przygotowanym stanowisku wystarczy START.cmd. Przy przenoszeniu projektu użyj Pythona 3.12 x64 i wersji z requirements.txt w osobnym środowisku. Przed doinstalowaniem czegokolwiek sprawdź wolne miejsce, zapis w katalogu oraz licencje wag.

| Element | Przygotowanie |
|---|---|
| Obraz CPU | python prepare_image_model.py --download pobiera przypięte wagi SDXS i mały autoenkoder, ok. 1,77 GB. python compact_image_model.py przygotowuje opcjonalny zestaw etapów INT8, ok. 442 MB, z użyciem pakietu onnx 1.18.0 w katalogu narzędzi wskazanym przez --onnx-tools. KADR_SDXS_DIR może wskazać inny katalog wag. [Model bazowy i licencja](https://huggingface.co/IDKiro/sdxs-512-dreamshaper) |
| Mowa i ruch | python prepare_performance_models.py pobiera trzy pliki o łącznej wielkości 276 471 192 B i sprawdza SHA-256. Zmienna KADR_POLISH_VOICE wskazuje model głosu Piper, który wymaga sąsiedniego pliku .onnx.json. KADR_PERFORMANCE_MODELS wskazuje katalog wag postaci. [Głosy polskie Piper](https://huggingface.co/rhasspy/piper-voices/tree/main/pl/pl_PL) |
| RIFE | python neural_video.py --prepare-rife pobiera model 4.9 o wielkości 21 458 882 B. KADR_RIFE_PATH wskazuje plik ONNX. [Wagi](https://huggingface.co/edgetools/rife/tree/321b593c5f36c26f5b08fa2838dcf5eece382fa0) |
| Planowanie | KADR_LLAMA_EXE wskazuje llama-server.exe, a KADR_LLM_MODEL plik GGUF Instruct. Na tym komputerze studio odnalazło wersję CPU llama.cpp oraz Qwen2.5-0.5B. Lokalny tłumacz PL → EN jest opcjonalny; ścieżkę ustawia KADR_TRANSLATION_DIR. |
| ComfyUI | KADR_COMFY_URL wskazuje lokalny serwer. Profil tego stanowiska używa 127.0.0.1:8189. Studio sprawdza odpowiedzi API i przesyła zadanie do kolejki właściciela silnika. |
| Interfejs | Źródła Next.js App Router i React znajdują się w web. Skrypt start-web.ps1 -BuildOnly służy do przygotowania produkcyjnej wersji na D:. Do zwykłego startu służy START.cmd. |

Testy regresji uruchamia polecenie `python -B -m unittest discover -s tests -v` w katalogu projektu. Dłuższe testy rzeczywistej dyfuzji włącza KADR_IMAGE_ACCEPTANCE=1. Testy portretu i transferu przyjmują ścieżki w KADR_TEST_FACE, KADR_TEST_BODY i KADR_TEST_DRIVER. Pliki źródłowe próbek oraz informacje o pochodzeniu materiałów opisano w folderze Przyklady.
