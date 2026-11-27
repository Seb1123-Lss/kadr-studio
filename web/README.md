# Kadr Studio · interfejs Next.js

Polski interfejs działa pod adresem [127.0.0.1:7877](http://127.0.0.1:7877). Zleca produkcję do lokalnego silnika Python na porcie 7876. Wybierz **Edytor i eksport**, aby otworzyć pełne ustawienia, albo wybierz materiał na płótnie, aby otworzyć jego inspektor.

## Uruchomienie na Windows

1. Uruchom backend w katalogu aplikacji przez `python server.py`.
2. Przy pierwszej konfiguracji wykonaj `.\start-web.ps1 -BuildOnly` z katalogu aplikacji. Ten krok sprawdza zapis, miejsce na dysku i Node.js 22+. Pobiera zależności z publicznego rejestru npm i kompiluje aplikację. Moduły i pamięć podręczna kompilacji trafiają do katalogu tymczasowego na szybkim dysku. Ścieżkę można wskazać przez KADR_WEB_BUILD. Gotowy serwer, statyczne zasoby i biblioteka produkcji są przechowywane na D. Opłata za API wynosi 0 zł.
3. Uruchom `.\start-web.ps1` i otwórz adres studia. Ścieżkę roboczą można zmienić przez `KADR_WEB_RUNTIME`. Domyślną jest `D:\KadrStudio\web-runtime`.

## Rozmowa i płótno

W trybie automatycznym lokalny model wybiera narzędzie dla niejednoznacznego polecenia. Bezpośrednie polecenia, np. „Narysuj…” lub „Przeczytaj…”, trafiają do odpowiedniego narzędzia od razu. Można także wskazać tryb na liście. Wybierz **Rozmowa z modelem**, aby zadawać pytania i śledzić odpowiedź w trakcie pisania. Model GGUF i program llama.cpp są wykrywane jak w reżyserze Python. Własne ścieżki ustawiają zmienne `KADR_LLM_MODEL` i `KADR_LLAMA_EXE`.

Gotowe materiały znajdziesz w bibliotece. Dodaj je do płótna, przeciągnij na wybrane miejsce, połącz boczne uchwyty i użyj narzędzia pod obrazem lub filmem. Ręczne połączenia służą do organizacji ujęć. Studio przechowuje układ i rozmowę w danej przeglądarce. Pliki i kolejka są zapisywane przez lokalny backend. Scenopis z kolejki można wczytać na oś czasu, poprawić pojedyncze ujęcie w rozmowie i wysłać do eksportu.

## Odtwarzanie osi czasu

W kolejce wybierz zakończony scenopis lub montaż i kliknij **Wczytaj plan**. Pod płótnem Remotion Player łączy wygenerowane pliki ujęć zgodnie z czasami zapisanymi w projekcie. Możesz przejść do wybranego ujęcia, włączyć napisy oraz odtworzyć gotowy film z miksem. Zmienione ujęcie czeka na nowy podgląd. Eksport MP4 wykonuje lokalny FFmpeg.

Remotion 4.0.547 stosuje własną licencję. Osoby fizyczne, organizacje non-profit i firmy mające do trzech pracowników mogą korzystać z wersji bezpłatnej. Licencja przewiduje także bezpłatną ocenę produktu przed wykorzystaniem komercyjnym. Dla firm wymagających licencji płatnej osadzanie odtwarzacza w takim edytorze mieści się w planie Automators. W sprawdzonym cenniku stawka wynosi 0,01 USD za render przy minimum 100 USD miesięcznie. W projekcie wykorzystano wyłącznie lokalny podgląd i eksport. [Warunki licencji](https://github.com/remotion-dev/remotion/blob/main/LICENSE.md) · [Cennik producenta](https://www.remotion.dev/pricing)

## Opcjonalne usługi

Produkcja lokalna działa bez kluczy. Wyceny płatnych modeli i potwierdzenia obsługuje backend. Studio może odczytać status wcześniej wysłanego zadania fal za pomocą serwerowego `FAL_KEY`. Pytania w czacie korzystają z Vercel AI SDK i dostawcy OpenAI skierowanego na krótkotrwały serwer llama.cpp działający na tym komputerze.

Do prywatnych kopii Supabase przypisz `KADR_SUPABASE_URL`, `KADR_SUPABASE_SERVICE_ROLE` i `KADR_SUPABASE_PRIVATE_BUCKET` jako zmienne serwerowe. Własny bucket musi istnieć i być prywatny. Studio sprawdza ten warunek przed wysłaniem wybranego pliku. Kopia wymaga jawnego działania w podglądzie pliku lub zaznaczenia archiwizacji dla danego zlecenia. Obowiązuje taryfa przechowywania i transferu z konta użytkownika. Klucze pozostają na serwerze. Po zmianie konfiguracji uruchom ponownie interfejs oraz backend.
