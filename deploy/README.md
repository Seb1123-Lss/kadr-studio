# Wersja internetowa z kredytami

Po zalogowaniu użytkownik wybiera obraz lub film, wpisuje opis i akceptuje wyświetloną kwotę. Jeden kredyt studia odpowiada 0,01 USD. Tabela pokazuje szacowany koszt generacji. Przed włączeniem usługi sprawdź ceny dostawcy. Opłaty Vercel i Supabase zależą dodatkowo od planu i wykorzystania.

| Operacja | Wynik | Rezerwacja | Szacunek fal |
| --- | --- | ---: | ---: |
| `txt2img` · FLUX 1.1 Pro | 1 obraz JPEG, 512 × 512 | 4 kredyty | 0,04 USD za rozpoczęty megapiksel. [Cennik FLUX](https://fal.ai/models/fal-ai/flux-pro/v1.1) |
| `txt2video` · Kling 3 Standard | 1 film MP4, 5 sekund, 16:9, bez generowania dźwięku | 42 kredyty | 0,084 USD za sekundę, łącznie 0,42 USD. [Cennik Kling](https://fal.ai/models/fal-ai/kling-video/v3/standard/text-to-video) |

## Uruchomienie na serwerze

1. We własnym projekcie Supabase wykonaj całą migrację z `deploy/credits.sql`. Tworzy tabele, funkcje transakcyjne i prywatny zasobnik `kadr-results`. Można uruchomić ją ponownie. Przy aktualizacji z wydania obrazowego migracja zachowuje konta, salda, wpłaty oraz historię zleceń i dodaje obsługę MP4.
2. W Supabase Auth utwórz konto z adresem e-mail. Użytkownik może zalogować się ustawionym hasłem lub zamówić jednorazowy link na swój adres. Ustaw produkcyjny adres pracowni jako **Site URL** w **Authentication → URL Configuration** i dodaj ten sam adres do **Redirect URLs**. Link otwiera stronę główną aplikacji. Saldo nowego konta wynosi zero. Doładowanie wykonuje administrator w SQL Editor, podstawiając identyfikator konta z Auth. Przy ponowieniu tej samej operacji użyj tego samego identyfikatora wpłaty.
3. W Vercel wybierz **Import**, repozytorium **Seb1123-Lss/kadr-studio**, **Root Directory** ustaw na `web`, a jako framework wybierz **Next.js**. W tej lokalizacji znajdują się `package.json` i `vercel.json`. Ustaw zmienne z tabeli i uruchom wdrożenie. Środowisko hostowane pokazuje stronę konfiguracji, dopóki połączenie z bazą i prywatnym zasobnikiem nie przejdzie kontroli.
4. Zaloguj się i sprawdź saldo. Przyciski „Wygeneruj obraz” i „Wygeneruj film” po akceptacji ceny składają płatne zlecenie w fal. Przeglądarka otrzymuje publiczny klucz aplikacji Supabase i sesję użytkownika. Klucze administracyjne i klucz fal pozostają na serwerze.

| Zmienna | Wartość |
| --- | --- |
| `KADR_HOSTED_ENABLED` | `1` po konfiguracji kont i kredytów |
| `SUPABASE_URL` | Adres HTTPS projektu Supabase |
| `SUPABASE_PUBLISHABLE_KEY` | Publiczny klucz z Vercel Marketplace. Obsługiwana jest także starsza nazwa `SUPABASE_ANON_KEY` i JWT z rolą `anon`. |
| `SUPABASE_SECRET_KEY` | Serwerowy klucz administracyjny Supabase. Obsługiwana jest także starsza nazwa `SUPABASE_SERVICE_ROLE_KEY`. |
| `FAL_KEY` | Klucz serwerowy fal z dostępem do FLUX 1.1 Pro i Kling 3 Standard |
| `CRON_SECRET` | Losowy sekret wywołania harmonogramu serwerowego, co najmniej 32 znaki |

Przykład polecenia administratora do naliczenia 20 kredytów po uzgodnieniu wpłaty.

```sql
select public.kadr_grant('<UUID konta>'::uuid, 20, '<unikalny identyfikator wpłaty>');
```

Konto użytkownika i sesję weryfikuje Supabase Auth. Serwer ogranicza listy, zadania i wyniki do identyfikatora zalogowanego użytkownika. Odbiór dopuszcza JPEG do 6 MiB lub MP4 do 48 MiB. Dla MP4 sprawdza typ kontenera, obecność ścieżki obrazu i czas trwania. Plik trafia do prywatnego katalogu właściciela. Podpisany odsyłacz jest ważny 5 minut. Osoba mająca odsyłacz może odczytać plik do jego wygaśnięcia. Kopia w fal podlega retencji konta dostawcy. [Supabase Auth](https://supabase.com/docs/reference/javascript/auth-getuser) · [Podpisane odsyłacze](https://supabase.com/docs/reference/javascript/storage-from-createsignedurl) · [Kolejka fal](https://fal.ai/docs/documentation/model-apis/inference/queue).

## Rozliczenie i odzyskiwanie

Baza sprawdza parę operacji i ceny, rezerwuje kredyty oraz przyznaje pojedyncze prawo wysłania zadania w jednej transakcji z blokadą portfela. Ponowienie z tym samym `request_id`, operacją i opisem odczytuje poprzednie zadanie. Zmiana opisu albo operacji pod istniejącym identyfikatorem powoduje błąd 409. Limit wynosi pięć nowych zadań na konto w ruchomym oknie 60 sekund. Wyraźne odrzucenie żądania zwraca kredyty raz.

Przy zerwanym połączeniu w momencie płatnego wysłania zadanie może uzyskać status `uncertain`. Rezerwacja zostaje przy zadaniu, a ponowienie z jego identyfikatorem odczytuje stan. Administrator porównuje czas i zadanie z historią fal. Jeśli znalazł przyjęte zlecenie, podpina istniejący numer dostawcy. Jeśli potwierdził odrzucenie, rozlicza zwrot.

```sql
-- Po potwierdzeniu istniejącego numeru w fal
select public.kadr_update('<UUID konta>', '<UUID zadania studia>', 'queued', '<UUID zlecenia fal>');

-- Po potwierdzeniu odrzucenia przez fal
select public.kadr_update('<UUID konta>', '<UUID zadania studia>', 'failed', null, null, 'Zweryfikowano odrzucenie przez fal.');
```

Otwarta pracownia odpytuje stan zleceń i pobiera ukończone pliki. Harmonogram Vercel w `web/vercel.json` wywołuje `/api/cron/collect` raz dziennie o 03:17 UTC, także po zamknięciu strony. Odbiorca wymaga sekretu `CRON_SECRET`, obsługuje maksymalnie pięć oczekujących zleceń i zwraca łączne liczniki. Wspólna blokada odczytu ogranicza sprawdzanie fal do jednego odpytywania na zadanie co 12 sekund. Częstotliwość harmonogramu i liczba nowych zleceń wpływają na czas odbioru.

## Kontrakt HTTP

- `GET /api/hosted/status` udostępnia wyceny i informację o konfiguracji.
- `GET /api/hosted/jobs` zwraca saldo i ostatnie 40 zleceń zalogowanego użytkownika.
- `POST /api/hosted/jobs` przyjmuje JSON z `op`, `prompt`, identyfikatorem UUID w `request_id`, flagą `confirm: true` i polem `expected_credits` równym 4 lub 42 zgodnie z ofertą. Zwraca `job` i `balance`.
- `GET /api/hosted/jobs/<id>` zwraca bieżący stan, saldo i tymczasowy `job.result_url` dla gotowego pliku.

Ścieżki zleceń wymagają nagłówka `Authorization: Bearer <token sesji Supabase>`. Błędny token zwraca 401, brak środków 402, brak dostępu do zadania 404, konflikt ponowienia 409 i przekroczenie limitu 429.

## Testy

Program `deploy/test-hosted.cjs` uruchamia właściwą migrację i funkcje SQL w PGlite (PostgreSQL w WebAssembly). Uruchom go w środowisku developerskim Node z pakietami `@electric-sql/pglite` i `typescript`, albo ustaw `KADR_PGLITE_MODULE` i `KADR_TYPESCRIPT_MODULE` na lokalne ścieżki do tych modułów. Test tworzy obraz JPEG i pięciosekundowy film z jednolitym niebieskim tłem za pomocą FFmpeg z obsługą MJPEG i libx264. Używa `KADR_FFMPEG`, polecenia `ffmpeg` z PATH lub istniejącego Pythona z modułem `imageio_ffmpeg`. Lokalizację Pythona można wskazać przez `KADR_PYTHON`.

```text
node deploy/test-hosted.cjs
```

Testy obejmują ponowną migrację, brak środków, zgodę, pojedyncze rozliczenie przy dziesięciu równoległych rezerwacjach i sześciu ponowieniach filmu, zwrot, utratę potwierdzenia, limit tempa i izolację dwóch właścicieli. Sprawdzają również odbiór prawidłowych JPEG i MP4, odrzucenie uszkodzonego lub zbyt dużego filmu oraz odbiór w tle. Aby sprawdzić migrację z wcześniejszego wydania na istniejących danych, ustaw dodatkowo `KADR_PREVIOUS_SQL` na kopię poprzedniej migracji obrazowej. Ten wariant przeszedł osiem grup testów.

PGlite wykonuje instrukcje na jednym połączeniu PostgreSQL. Test integracyjny symuluje odpowiedzi HTTP Auth, Storage i fal oraz zapisuje do testowego zasobnika rzeczywiste pliki utworzone przy uruchomieniu testu. Wykonano zero płatnych generacji chmurowych.
