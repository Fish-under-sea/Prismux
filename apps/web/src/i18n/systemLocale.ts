import { SUPPORTED_LOCALES } from "./locales";

const TIMEZONE_TO_LOCALE: Readonly<Record<string, string>> = {
  // Simplified Chinese (zh)
  "asia/shanghai": "zh",
  "asia/chongqing": "zh",
  "asia/chungking": "zh",
  "asia/harbin": "zh",
  "asia/kashgar": "zh",
  "asia/urumqi": "zh",
  "asia/beijing": "zh",
  "asia/hong_kong": "zh",
  "asia/macau": "zh",
  "asia/macao": "zh",
  "asia/taipei": "zh",
  prc: "zh",
  roc: "zh",
  hongkong: "zh",
  // Japanese (ja)
  "asia/tokyo": "ja",
  japan: "ja",
  // Korean (ko)
  "asia/seoul": "ko",
  rok: "ko",
  // German (de)
  "europe/berlin": "de",
  "europe/busingen": "de",
  "europe/vienna": "de",
  "europe/zurich": "de",
  // French (fr)
  "europe/paris": "fr",
  "europe/monaco": "fr",
  // Spanish (es)
  "europe/madrid": "es",
  "atlantic/canary": "es",
  "america/mexico_city": "es",
  "america/argentina/buenos_aires": "es",
  "america/bogota": "es",
  "america/lima": "es",
  "america/santiago": "es",
  "america/caracas": "es",
  "america/guayaquil": "es",
  "america/la_paz": "es",
  "america/montevideo": "es",
  "america/asuncion": "es",
  "america/panama": "es",
  "america/costa_rica": "es",
  "america/guatemala": "es",
  "america/havana": "es",
  "america/santo_domingo": "es",
  "america/managua": "es",
  "america/tegucigalpa": "es",
  "america/el_salvador": "es",
  "america/tijuana": "es",
  "america/monterrey": "es",
  "america/cancun": "es",
  // Brazilian Portuguese (pt-BR)
  "america/sao_paulo": "pt-BR",
  "america/fortaleza": "pt-BR",
  "america/recife": "pt-BR",
  "america/bahia": "pt-BR",
  "america/belem": "pt-BR",
  "america/manaus": "pt-BR",
  "america/cuiaba": "pt-BR",
  "america/campo_grande": "pt-BR",
  "america/porto_velho": "pt-BR",
  "america/rio_branco": "pt-BR",
  "america/boa_vista": "pt-BR",
  "america/maceio": "pt-BR",
  "america/araguaina": "pt-BR",
  "america/santarem": "pt-BR",
  "america/noronha": "pt-BR",
  "brazil/east": "pt-BR",
  "brazil/west": "pt-BR",
  // Russian (ru)
  "europe/moscow": "ru",
  "europe/kaliningrad": "ru",
  "europe/samara": "ru",
  "europe/volgograd": "ru",
  "europe/saratov": "ru",
  "europe/astrakhan": "ru",
  "europe/ulyanovsk": "ru",
  "europe/kirov": "ru",
  "asia/yekaterinburg": "ru",
  "asia/omsk": "ru",
  "asia/novosibirsk": "ru",
  "asia/barnaul": "ru",
  "asia/tomsk": "ru",
  "asia/novokuznetsk": "ru",
  "asia/krasnoyarsk": "ru",
  "asia/irkutsk": "ru",
  "asia/chita": "ru",
  "asia/yakutsk": "ru",
  "asia/khandyga": "ru",
  "asia/vladivostok": "ru",
  "asia/ust-nera": "ru",
  "asia/magadan": "ru",
  "asia/sakhalin": "ru",
  "asia/srednekolymsk": "ru",
  "asia/kamchatka": "ru",
  "asia/anadyr": "ru",
  "w-su": "ru",
  // Swedish (sv)
  "europe/stockholm": "sv",
};

/** Maps a host IANA timezone to a supported UI locale when available; null otherwise. */
export function resolveLocaleFromTimezone(
  timeZone: string | null | undefined,
  supportedLocales: ReadonlyArray<string> = SUPPORTED_LOCALES,
): string | null {
  if (typeof timeZone !== "string") return null;
  const candidate = TIMEZONE_TO_LOCALE[timeZone.trim().toLowerCase()];
  if (!candidate) return null;
  return supportedLocales.find((loc) => loc.toLowerCase() === candidate.toLowerCase()) ?? null;
}

/**
 * Resolves effective locales when `language` is `"system"` without overriding explicit choices;
 * falls back to host timezone and desktop locale when `navigator.languages` is `en` or empty.
 */
export function resolveEffectiveSystemLocales(input: {
  readonly navigatorLanguages: ReadonlyArray<string>;
  readonly timeZone?: string | null | undefined;
  readonly desktopSystemLocale?: string | null | undefined;
  readonly supportedLocales?: ReadonlyArray<string>;
}): ReadonlyArray<string> {
  const supported = input.supportedLocales ?? SUPPORTED_LOCALES;
  const primary = input.navigatorLanguages.filter(
    (tag): tag is string => typeof tag === "string" && tag.trim().length > 0,
  );
  const firstBase = primary[0]?.trim().toLowerCase().split(/[-_]/)[0];
  const tzLocale = resolveLocaleFromTimezone(input.timeZone, supported);
  const desktopLocale =
    typeof input.desktopSystemLocale === "string" && input.desktopSystemLocale.trim().length > 0
      ? input.desktopSystemLocale.trim()
      : null;
  const desktopBase = desktopLocale?.toLowerCase().split(/[-_]/)[0];

  if (!firstBase || firstBase === "en") {
    const inferred: string[] = [];
    if (tzLocale && tzLocale !== "en") inferred.push(tzLocale);
    if (desktopLocale && desktopBase && desktopBase !== "en") inferred.push(desktopLocale);
    if (inferred.length > 0) {
      return [...inferred, ...primary];
    }
  }

  if (
    primary.some((tag) => /^zh[-_](hant|tw|hk|mo)\b/i.test(tag.trim())) &&
    !primary.some((tag) => /^zh($|[-_](hans|cn|sg)\b)/i.test(tag.trim()))
  ) {
    return [...primary, "zh"];
  }

  return primary;
}

export function readHostTimezone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ?? null;
  } catch {
    return null;
  }
}

export function readDesktopSystemLocale(): string | null {
  try {
    if (typeof window === "undefined") return null;
    const bridge = (
      window as { desktopBridge?: { getSystemLocale?: () => string | null | undefined } }
    ).desktopBridge;
    const locale = bridge?.getSystemLocale?.();
    return typeof locale === "string" && locale.trim().length > 0 ? locale : null;
  } catch {
    return null;
  }
}
