# Translify CLI

Push, pull and publish [Translify](https://translify.tommasofeltrin.work) translations from your repository.

The CLI reads a `translify.json` that maps your translation files (i18next JSON, XLIFF or Flutter ARB) to a Translify project, and uses a project **secret key** to:

- `push` source and target files up to Translify,
- `pull` the current translations back into your files,
- `status` to fail CI when local files differ from Translify,
- `publish` an environment.

Complete example apps — React + i18next at runtime, Flutter (ARB) and Angular (XLIFF) at build time — live in [translify-examples](https://github.com/chesterbrains/translify-examples).

## Install

### Homebrew (macOS and Linux)

```bash
brew install chesterbrains/tap/translify

# later, to move to the newest release
brew upgrade translify
```

The formula installs the same standalone binary as the script below and is updated by every release. If you installed with the script before, remove `~/.local/bin/translify` so it does not win on your `PATH`. If a release is ever withdrawn, `brew upgrade` leaves a machine that already has it alone: run `brew update && brew reinstall translify` to move back to the version the tap serves.

### Scoop (Windows)

```powershell
scoop bucket add chesterbrains https://github.com/chesterbrains/homebrew-tap
scoop install chesterbrains/translify

# later, to move to the newest release
scoop update
scoop update translify
```

The bucket lives in the same repository as the Homebrew tap and is updated by every release. It installs the standalone binary (`translify-windows-x64.exe`, no Node needed), which also runs on Arm Windows. Scoop needs git to add a bucket and to update (`scoop install git`). If a release is ever withdrawn, Scoop leaves a machine that already has it alone: run `scoop update`, then `scoop uninstall translify` and `scoop install chesterbrains/translify`. Without the first command Scoop reinstalls the version it already knows.

### Standalone binary (no Node needed)

macOS and Linux (x64 or arm64):

```bash
curl -fsSL https://github.com/chesterbrains/translify-cli/releases/latest/download/install.sh | sh
```

The script checks the download against the release's `SHA256SUMS` and installs `translify` to `~/.local/bin` (set `TRANSLIFY_INSTALL_DIR` to change it, `TRANSLIFY_VERSION=v0.1.0` to pin a version). It never uses `sudo`.

On Windows without Scoop, download `translify-windows-x64.exe` from the [releases page](https://github.com/chesterbrains/translify-cli/releases) and put it on your `PATH`.

### With Node

Requires Node 20 or newer.

```bash
# run without installing
npx translify --help

# or add it to a project
npm i -D translify
npx translify --help
```

`translify` is an alias of `@chesterbrains/translify-cli`: the same CLI, so `npm i -D @chesterbrains/translify-cli` and `npm i -D translify` both work.

## Create a secret key

In Translify, open your project's API keys, create a **secret key** (it starts with `sk_`) and give it the scopes you need: `PULL` to pull, run `status` and `get`, `PUSH` to push and `set`, `PUBLISH` to publish. The raw key is shown once.

Give the key to the CLI in one of two ways:

- set `TRANSLIFY_SECRET_KEY` (always wins; use this in CI), or
- run `translify login` (or let `translify init` ask for it) and paste it. It is stored in `~/.config/translify/credentials` (or under `$XDG_CONFIG_HOME`).

Never commit a key. Delivery keys (public keys used by apps to download published translations) do not work here.

## Quickstart: i18next

```
locales/
  en/common.json
  it/common.json
```

```bash
export TRANSLIFY_SECRET_KEY=sk_...
npx translify init            # detects your layout, asks for your key, writes translify.json
npx translify push --dry-run  # show what would change, write nothing
npx translify push
npx translify pull
```

`translify.json`:

```json
{
  "$schema": "https://unpkg.com/@chesterbrains/translify-cli/schema/translify.schema.json",
  "apiUrl": "https://translify.tommasofeltrin.work/api",
  "files": [
    { "pattern": "locales/{locale}/{namespace}.json", "format": "json" }
  ]
}
```

Every field is described in the [`translify.json` reference](#translifyjson-reference).

## Quickstart: Flutter

`l10n.yaml`:

```yaml
arb-dir: lib/l10n
template-arb-file: app_en.arb
output-localization-file: app_localizations.dart
```

`translify.json`:

```json
{
  "$schema": "https://unpkg.com/@chesterbrains/translify-cli/schema/translify.schema.json",
  "apiUrl": "https://translify.tommasofeltrin.work/api",
  "files": [
    { "pattern": "lib/l10n/app_{locale}.arb", "format": "arb", "namespace": "app" }
  ],
  "locales": { "en_US": "en-US" }
}
```

ARB files always use a fixed `namespace`. The `locales` map is only needed for locales that Flutter names with an underscore (`app_en_US.arb`); `translify init` suggests it for you.

Set the key first (`export TRANSLIFY_SECRET_KEY=sk_...` or `translify login`), then:

```bash
npx translify init
npx translify push
npx translify pull
flutter gen-l10n
```

`"@@locale"` is optional in ARB files: when it is absent, the file's locale is used. When it is present it must match the file's locale (case and `_`/`-` are ignored). On `pull`, the CLI writes `@@locale` using the locale name on disk (for example `en_US` in `app_en_US.arb`), as `flutter gen-l10n` expects.

## Angular (XLIFF)

Angular's `@angular/localize` writes a template interpolation as an inline `<ph>` element and a template ICU as
`{VAR_PLURAL, …}` / `{VAR_SELECT, …}`, and matches a translation's placeholders by the `equiv` name. Plain ICU text
(`Hello, {name}`) in an Angular XLIFF is therefore literal text at build time. Set `xliffDialect` on the rule and the
server converts both ways:

```json
{ "files": [{ "pattern": "src/locale/messages.{locale}.xlf", "format": "xliff", "namespace": "web", "xliffDialect": "angular" }] }
```

`translify init` reads `angular.json` and writes this rule for you (one per distinct translation path, namespace = project name); `ng extract-i18n` must be run with `--format=xlf2 --out-file messages.<sourceLocale>.xlf` so the source file matches it.

Give every template string `i18n="@@<key>"` so the unit ids are your keys. A translation file's `trgLang` must be the
Translify locale code: with `"locales": { "it": "it-IT" }` the file is still `messages.it.xlf`, but it declares
`trgLang="it-IT"`, or `push` is refused with `File targets it but it-IT was requested`. What `pull` writes:

| Translify value | Angular unit |
|---|---|
| `Hello, {name}` | `Hello, <ph id="0" equiv="INTERPOLATION" disp="{{ name }}"/>` |
| `{a} {b} {a}` | ids `0`, `1`, `2`; `equiv` `INTERPOLATION`, `INTERPOLATION_1`, `INTERPOLATION` (one name per distinct argument, in order of first appearance in the source; a translation reuses the source's names however it reorders them) |
| `{count, plural, one {{count} item} other {# items}}` (the whole message) | `{VAR_PLURAL, plural, one {<ph id="0" equiv="INTERPOLATION" disp="{{ count }}"/> item} other {<ph id="1" equiv="INTERPOLATION" disp="{{ count }}"/> items}}` |
| `{g, select, male {he} other {they}}` (the whole message) | `{VAR_SELECT, select, male {he} other {they}}` |

What `push` reads from `ng extract-i18n --format=xlf2` output:

| Angular | Translify argument |
|---|---|
| `<ph equiv="INTERPOLATION" disp="{{ name }}"/>` | `{name}` |
| `disp="{{ count() }}"`, `disp="{{ user.name }}"`, `disp="{{ price | currency }}"` | the head identifier: `{count}`, `{user}`, `{price}` (also through `!.` and `[…]`); two that collide become `{user}` and `{user_2}` |
| no usable `disp` | `{p0}`, `{p1}`, … from the `equiv` number |
| `VAR_PLURAL` / `VAR_SELECT` | named after the first interpolation inside its branches, else `count` / `value` |

Units Angular hashes for a message that mixes text with an ICU are dropped, and `<note category="location">` is not a
description. After a round trip `#` comes back as `{count}`, and a plural or select with no interpolation inside keeps
`count` / `value` as its argument.

Not supported in this version (the pull is refused with `XLIFF_DIALECT_UNSUPPORTED`, the push reports the unit): text
beside a plural or select, two ICUs in one message, a plural or select inside another, `selectordinal`, `number` /
`date` / `time` formats, a quoted literal brace (`'{'`), HTML inside a message, and keys whose placeholders are printf or
i18next rather than ICU. Give
such a key its own element so the ICU is the whole message, or move it to a JSON rule. A complete example is the
Angular app in [translify-examples](https://github.com/chesterbrains/translify-examples).

## Xcode (XLIFF)

Xcode exports and imports **XLIFF 1.2** (`<trans-unit>`), keeps printf placeholders (`%@`, `%lld`) literal, and spreads one
String Catalog entry over several units for plurals and substitutions. Set `xliffDialect: "xcode"` and `xliffOriginal` on the
rule and the server converts both ways; Translify keeps ICU, so the same catalog serves React, Flutter, Angular and iOS, and
iOS translations get placeholder validation (Xcode's own import accepts a target that lost its `%@` without a word).

```json
{ "files": [{ "pattern": "Localization/{locale}.xliff", "format": "xliff", "namespace": "ios",
              "xliffDialect": "xcode", "xliffOriginal": "Sources/App/Localizable.xcstrings" }] }
```

`translify init` finds every `.xcstrings` and writes this rule for you (namespace = catalog name, `xliffOriginal` = its path; `Localization/{locale}.xliff` unless locale-named `.xliff` files already sit in one folder).

Workflow:

1. Seed once: `xcodebuild -exportLocalizations -localizationPath out -exportLanguage en`, copy
   `out/en.xcloc/Localized Contents/en.xliff` to `Localization/en.xliff`, `translify push`.
2. Translate in Translify, then `translify pull`.
3. `xcodebuild -importLocalizations -localizationPath Localization/it.xliff` (a bare `.xliff` works; `<file original>`
   comes from `xliffOriginal`).

What `pull` writes (arguments are positional, numbered by first appearance in the source, so a reordered translation keeps
its meaning; the printf type comes from the push that created the key, else `%@` for text, `%lld` for a plural's count, `%f`
for a fraction):

| Translify value | Units |
|---|---|
| `Hello, {name}` | `key` → `Hello, %1$@` |
| `{count, plural, one {# item} other {# items}}` | `key\|==\|plural.one` → `%1$lld item`, `key\|==\|plural.other` → `%1$lld items` |
| `You have {count, plural, one {# item} other {# items}} in your cart, {name}` | `key` → `You have %1$#@count@ in your cart, %2$@`, plus `key\|==\|substitutions.count.plural.one` / `.other` |
| untranslated | the unit has a `<source>` and no `<target>`, which Xcode shows as untranslated |

What `push` reads: `%@` / `%1$@` → `{arg1}` (renamed to the key's own argument when the key already exists), `%lld` →
`{arg2, number}` or `#` inside a plural, `%.2f` → `{arg, number}`, `%%` → `%`; `|==|plural.*` units → one ICU plural named `count`;
a `%#@name@` substitution → the plural inside the sentence. The printf types are kept in the key's metadata for the next
pull. Device variations (`|==|device.*`), unknown unit kinds and legacy `.strings`/`.stringsdict` exports are reported as
`unsupportedVariation` and skipped.

Not supported in this version (the pull is refused with `XLIFF_DIALECT_UNSUPPORTED`): `select` and `selectordinal`, exact
matches (`=0`) and `offset`, two plurals in one message, nested plurals, number formats without a known printf type (e.g.
currency), a translation whose shape differs from the source (plain text for a plural), and keys whose
placeholders are printf or i18next rather than ICU. A complete example is `examples/ios-xcstrings` in
[translify-examples](https://github.com/chesterbrains/translify-examples).

## Android (strings.xml)

Android keeps strings in `res/values/strings.xml` (default language) and `res/values-<qualifier>/strings.xml`
(translations). Set `format: "android"` and a fixed `namespace` on the rule; Translify keeps ICU, so the same keys serve
React, Flutter, iOS and Android, and Android translations get placeholder validation (`%1$s` lost in Italian fails
at runtime, not at build).

```json
{ "files": [{ "pattern": "app/src/main/res/values-{locale}/strings.xml", "format": "android", "namespace": "strings" }] }
```

`translify init` finds every `res/values/*.xml` whose root is `<resources>` and writes one rule per file (namespace =
file name, kebab-case; `donottranslate.xml` is skipped). Several modules with a `values/` directory get a note.

The folder qualifier follows Android's rules: `it` → `values-it`, `pt-BR` → `values-pt-rBR`, anything else (a script, a
three-letter language) → `values-b+sr+Latn`. The project's **default locale is the plain `values/` folder**, so the CLI
asks the server for it (one `whoami` per run) and the `-{locale}` part of the pattern disappears for it. The `locales` map
still applies after this mapping, for anything unusual.

Workflow:

1. `translify push` sends `values/strings.xml` (the default locale) and any `values-*` files you already have.
2. Translate in Translify.
3. `translify pull` writes `values-it/strings.xml` and the rest. Android falls back to `values/` for a string a locale
   does not have, so untranslated keys are left out.

What `pull` writes (positions are kept exactly as the pushed `values/strings.xml` wrote them: `%2$s by %1$s` stays
`%2$s by %1$s`, gaps like `%1$s %3$s` are kept, and a plural's count keeps its position, e.g. `%2$d songs by %1$s`. Only keys
created in the web UI or from another format are numbered by first appearance in the source. Translations are written with
the same positions as the source, so a reordered Italian keeps its meaning. The specifier comes from the push that created
the key, else `%s` for text, `%d` for a plural's count, `%f` for a fraction):

| Translify value | Written |
|---|---|
| `Hello, {name}` | `<string name="key">Hello, %1$s</string>` |
| `{count, plural, one {# item} other {# items}}` (the whole message) | `<plurals name="key">` with `<item quantity="one">%1$d item</item>`, `<item quantity="other">%1$d items</item>` |
| `Save 10% with {code}` | `Save 10%% with %1$s` (`%` is written `%%` for every key that has placeholders) |
| `colors.0`, `colors.1` pushed from a `<string-array>` | `<string-array name="colors">` with one `<item>` each; left out of a locale until every item is translated |
| a description | `<!-- … -->` above the element, in the default-locale file |

Elements are sorted by key with a four-space indent, so `translify status` is byte-stable.

What `push` reads: `<string>`, `<plurals>` (one ICU plural, `other` required) and `<string-array>` (keys `name.0`, `name.1`, …).
`%s` / `%1$s` → `{arg1}` (renamed to the key's own argument when the key already exists), `%d` → `{arg2}` or `#` inside a
plural, `%.2f` → `{arg, number}`, `%%` → `%` (always, whether or not the string has a placeholder). `<b>`, `<i>` and `<a href>` tags are kept as they are; `<xliff:g>` tags are
dropped and their content kept. Escapes are read like Android does (`\'`, `\"`, `\n`, `\uXXXX`, quotes preserve
whitespace) and written back the same way: apostrophes are always escaped (`\'`), a string with leading, trailing or
doubled spaces is wrapped in quotes, `&`, `<` and `>` in text become entities. Resources that are not strings
(`<bool>`, `<dimen>`, `<color>`, …) are skipped with a warning, as are strings marked `translatable="false"`.

Advice:

- Keep `translatable="false"` strings (and everything that is not a string: dimens, colors, styles) in
  `donottranslate.xml` or another file you do not push. A pull **rewrites** the file, so anything Translify does not hold
  would be dropped, and a push warns with a count of what it skipped.
- A literal `<b>` in a text is written back as a tag: a stored `<b>` cannot be told apart from markup. Keep a string
  that must show a literal tag out of Translify (`translatable="false"`).
- Keys must match `[A-Za-z_][A-Za-z0-9_.]*`: a `-` collides in `R` and a leading digit does not compile.

Not supported in this version (the pull is refused with `ANDROID_UNSUPPORTED`, the push reports the element): `select` and
`selectordinal`, exact matches (`=0`) and `offset`, text around a plural (the plural must be the whole message), two
plurals in one message, nested plurals, number formats without a known printf type (e.g. currency), a translation whose
shape differs from the source (plain text for a plural), keys whose placeholders are printf or i18next rather than ICU,
keys with a `-` or a leading digit, and a string-array whose item keys are not contiguous from `.0`. Pushing a
`<plurals>` without `other`, an unknown `quantity`, or an `<item>` without `type="string"` is a row error.

## iOS (.strings / .stringsdict)

Classic iOS and macOS projects keep strings in `<locale>.lproj/Localizable.strings` (plain text) and
`<locale>.lproj/Localizable.stringsdict` (plurals). Translify holds one ICU value per key, so a key lives in one of the
two files, decided by its **default-locale** value: plain text goes to `.strings`, a plural (or text with one plural) goes
to `.stringsdict`. Add two rules with the same `namespace`, one per format:

```json
{
  "files": [
    { "pattern": "Sources/App/{locale}.lproj/Localizable.strings", "format": "strings", "namespace": "localizable" },
    { "pattern": "Sources/App/{locale}.lproj/Localizable.stringsdict", "format": "stringsdict", "namespace": "localizable" }
  ]
}
```

`translify init` finds every `<locale>.lproj/<Table>.strings` / `.stringsdict` and writes the rules (namespace = table
name, kebab-case); `init` only notes a table that exists in `Base.lproj` alone, so add the `locales` mapping yourself
(see below). Projects on a String Catalog (`.xcstrings`) should use the
[Xcode (XLIFF)](#xcode-xliff) dialect instead: it round-trips the catalog through Xcode's own import and export, and this
format is for projects that still ship `.strings` files.

What `pull` writes (arguments are positional Foundation printf, numbered by first appearance in the source; the specifier
comes from the push that created the key, else `@` for text, `lld` for a plural's count or `{n, number}`, `f` for a fraction):

| Translify value | Written |
|---|---|
| `Welcome` | `.strings`: `"key" = "Welcome";` |
| `Hello, {name}` | `.strings`: `"key" = "Hello, %1$@";` |
| `{n, number} of {total, number}` | `.strings`: `"key" = "%1$lld of %2$lld";` (positions follow the source, so a reordered translation keeps its meaning) |
| `Save 10% with {code}` | `.strings`: `"key" = "Save 10%% with %1$@";` (`%` is written `%%` only for keys that have placeholders; push always reads `%%` as `%`) |
| `{count, plural, =0 {No items} one {# item} other {# items}}` (the whole message) | `.stringsdict`: `NSStringLocalizedFormatKey` = `%1$#@count@` with one variable holding `zero` / `one` / `other` (`=0` is `zero`) |
| `{name} has {count, plural, one {# song} other {# songs}}` | `.stringsdict`: the text stays in `NSStringLocalizedFormatKey` (`%1$@ has %2$#@count@`) and the plural is its variable |
| a description | `/* … */` on the line directly above the entry, in the default-locale file only |

`.strings` escapes `\"`, `\\`, `\n`, `\t`, `\r` and `\Uxxxx`; push reads them back. Entries are sorted by key with a blank
line between them, so `translify status` is byte-stable. A comment is the key's description only when it sits directly
above the entry (`/* … */` or `// …`, no blank line in between); a trailing comment on the same line is ignored, and
Xcode's `No comment provided by engineer.` is dropped.

Workflow:

1. `translify push` sends `en.lproj/Localizable.strings` and `.stringsdict` (the default locale) and any other `.lproj` you
   already have.
2. Translate in Translify.
3. `translify pull` writes the other `.lproj` files. iOS falls back to the development language for a key a locale does not
   have, so untranslated keys are left out. On Xcode projects without synchronized folders, add a newly pulled
   `<locale>.lproj` to the app target (drag it into Xcode, or add the localization in the project settings), or it is not bundled.

The first `pull` normalises the source file (drops header and `// MARK:` comments and the genstrings default comment, re-sorts
entries); commit it before relying on `status` in CI.

A namespace configured with only a `strings` rule never writes its plural keys (the server routes them to `.stringsdict`),
and `status` will not notice; add the `stringsdict` rule when you add plurals.

`Base.lproj` is not a locale: map it to the default language with `"locales": { "Base": "en-US" }`.

Keys must be identifiers (letters, digits, `.`, `_`, `-`; at most 255 characters). Keys with spaces or characters outside that
list (sentence keys such as `"Add to cart"`, English text used as the key) are refused as row error `invalidKey`; rename them
to identifiers, or keep those files on an XLIFF rule.

If one key appears in both the `.strings` and the `.stringsdict` of a locale, the push reports `duplicateKey` on the
`.strings` row: at runtime stringsdict wins, so that is the entry Translify keeps.

`--prune` with only one file of the pair archives only keys of that file's shape: a `.strings` push never trashes plural keys
and a `.stringsdict` push never trashes plain keys. Push both rules together to prune the whole namespace. The
empty-source safeguard looks at both files of a namespace.

UTF-16 files (Xcode's default for older projects) are refused with `File is UTF-16; convert it to UTF-8 (iconv -f UTF-16 -t UTF-8)`.

Not supported in this version (the pull is refused with `STRINGS_UNSUPPORTED`, the output lists the cells and why):
`select` and `selectordinal`, exact matches other than `=0`, `offset`, two plurals in one message, nested plurals, number
formats without a known printf type (e.g. currency), a translation whose shape differs from the source (plain text for a
plural), and keys whose placeholders are printf or i18next rather than ICU.

## Rails (YAML)

Rails keeps translations in `config/locales/*.yml`, one `<locale>:` root per file. Set `format: "yaml"`, `yamlDialect: "rails"`
and a fixed `namespace` on the rule (a `yaml` rule cannot use `{namespace}`: one rule is one namespace). Translify keeps ICU,
so the same keys serve React, Flutter, iOS, Android and Rails, and Rails translations get placeholder validation (a lost
`%{name}` in Italian fails at runtime, not at build).

```json
{
  "files": [
    { "pattern": "config/locales/{locale}.yml", "format": "yaml", "yamlDialect": "rails", "namespace": "app" },
    { "pattern": "config/locales/devise.{locale}.yml", "format": "yaml", "yamlDialect": "rails", "namespace": "devise" }
  ],
  "locales": { "en_US": "en-US" }
}
```

`translify init` looks in `config/locales` of a Rails app (a `Gemfile` or `config/application.rb` beside it) at the repo root or up to
two folders below it (`apps/web`, `backend`; patterns are written relative to the repo root), and writes one rule per file
shape: a locale in the file name (`devise.en.yml` → `devise.{locale}.yml`) or in a directory (`en/devise.yml` →
`{locale}/devise.yml`). The namespace is the file's name, kebab-case (`models/user.{locale}.yml` → `user`, or `models-user`
when `user` is taken; further clashes get `-2`, `-3`). The locale must look like a language code (`en`, `pt-BR`, `zh-Hant`),
and a shape counts only when two locales share it or its one locale has a real two-letter language (`de`, `pt-BR`; checked with the runtime's `Intl` data, and any two-letter code is accepted on a Node built without it), so `foo.bar.yml` is not read as locale `bar`
(it is listed in a note). A file with several locales (`all.yml`) or a root
that does not match its name is skipped with a note, as is a file named after the locale inside a locale folder
(`en/en.yml`: a pattern holds `{locale}` once, so rename it, e.g. `en/main.yml`), and so is a skipped file that one of the proposed rules would still
match (push would read it as a locale file): rename or move it. A `%YAML` directive and `---` before the root key are ignored.

The root key is the locale as the file names it. The `locales` map above is how `en_US:` on disk becomes the Translify
locale `en-US` (and back on pull). A file that holds several locales is refused on push.

Push sends the root key exactly as the file's path spells it, so `en_US.yml` and `en-US.yml` can both exist. Pull sends the
aliases of the `locales` map for locales the project has (only the requested locale with `--locale`; an older server that does not list its locales in `whoami` gets the whole map); when they do not fit one request (1500
characters) the pull is split into several requests, with no change to what is written.

Workflow:

1. `translify push` sends `config/locales/en.yml` (the default locale) and any other locale file you already have.
2. Translate in Translify.
3. `translify pull` writes the other locale files. Rails falls back to the default locale for a key a locale does not
   have, so untranslated keys are left out.

What `pull` writes (dotted keys nest, `#` in a plural becomes `%{count}`):

| Translify value | Written |
|---|---|
| `Hello, {name}` | `key: Hello, %{name}` |
| `Total: {amount, number}` | `key: "Total: %{amount}"` |
| `{count, plural, =0 {No items} one {# item} other {# items}}` (the whole message) | `key:` with `zero:` / `one:` / `other:` below it (`=0` is `zero`, categories sorted alphabetically) |
| `home.title` | `home:` with `title:` below it |
| `colors.0`, `colors.1` pushed from a list | `colors:` with one `- item` each; left out of a locale until every item is translated |
| a description | `# …` on the line directly above the key, in the default-locale file only |

A plural is a mapping of categories only (`other` required) and its count argument must be named `count`. `zero:` is `=0`
only for a locale with no CLDR `zero` category (English, Italian); for a locale that has one (Arabic) `zero` is `zero` and
`=0` is refused. A literal `%%` is kept exactly as written, so a pulled file pushed back is unchanged. A literal `%` that
sits directly before an argument or a literal `{` gets one extra `%` on pull so Rails still reads it as text: ICU `%{p}` is written `%%%{p}`.

Framework data: Rails files hold more than strings, and Translify keeps it. A list of strings is a set of keys `name.0`,
`name.1`, … (`nil` items such as the leading `~` of rails-i18n `date.month_names` are remembered, not given a key). Raw
values (booleans, numbers, symbols such as `:year`, other lists, `''`) are ordinary editable keys whose text is the YAML
literal; they are written Psych-normalized (`no` becomes `false`) and served as that plain text by every other format and by
delivery. Keys that come from a Rails file are always ICU, so rails-i18n strftime values such as `%Y-%m-%d` are literal
text, never printf placeholders.

Output is byte-identical to `i18n-tasks normalize`: `---` first line, keys sorted at every level, 2-space indent, comments
and anchors gone, trailing newline, `<locale>: {}` when empty. If you use i18n-tasks, tell it not to wrap long lines,
otherwise `normalize` folds a long value over several lines that Translify never wraps. In `config/i18n-tasks.yml`:

```yaml
data:
  yaml:
    write:
      line_width: -1
```

The first `pull` normalizes the files (drops comments other than descriptions, re-sorts, quotes the way Psych does); commit
them before relying on `status` in CI. After that a pull rewrites nothing that did not change.

What `push` reads: strings, plural mappings, lists and raw values; aliases and `<<` merges are expanded. `%{name}` →
`{name}`, every `%%` (`%%{x}` included) is kept exactly as written and stays literal text, other text is ICU-escaped. Comments directly above a key in the default-locale file become
its description. In a target-locale file an unquoted `yes` / `no` or number on a text key is stored as text with a warning,
and `''` or `~` on a text key is skipped with a warning (Rails falls back to the default). A raw value of another kind than the
source, or a list where the source is text, is a row error (`kindMismatch`); other row errors are `duplicateKey`,
`invalidKey`, `invalidPlural` and `unsupportedElement`. A YAML syntax error is `File is not valid YAML (line N)`.

Not supported in this version (the pull is refused with `YAML_UNSUPPORTED`, the output lists the cells and why): `select` and
`selectordinal`, exact matches other than `=0` and `offset`, text around a plural, two plurals in one message, nested
plurals, a plural not on `count`, number formats without a `%{}` equivalent (e.g. currency), an argument name outside
`[A-Za-z0-9_]`, a translation whose shape differs from the source, a key that is also
the prefix of another (`a` and `a.b`), a list with a gap in the default locale (`arrayGap`), a stored raw value that does not parse as its kind (`invalidRaw`), and keys created
elsewhere whose placeholders are printf or i18next rather than ICU. In a target locale a list with some but not all items translated is also `arrayGap`, on each empty item (all empty: the list is left out).

## Symfony (YAML)

Symfony keeps translations in `translations/`, one file per domain and locale. Set `format: "yaml"` and a Symfony
`yamlDialect` on the rule; the domain is the Translify namespace, so the rule uses `{namespace}`. Two file styles exist and
each has its own dialect:

- `translations/<domain>.<locale>.yaml` is the legacy style: placeholders are `%name%` and plurals use the pipe form
  (`one|other`). Use `"yamlDialect": "symfony"`.
- `translations/<domain>+intl-icu.<locale>.yaml` holds ICU messages that Symfony's `+intl-icu` loader reads verbatim. Use
  `"yamlDialect": "symfony-icu"`.

```json
{
  "files": [
    { "pattern": "translations/{namespace}.{locale}.yaml", "format": "yaml", "yamlDialect": "symfony", "jsonStyle": "flat" },
    { "pattern": "translations/{namespace}+intl-icu.{locale}.yaml", "format": "yaml", "yamlDialect": "symfony-icu" }
  ]
}
```

One namespace has one file per locale, and one style: a domain cannot be both legacy and ICU in the same project.
`.yml` is accepted as well as `.yaml` (write the extension you use in the pattern). Keys may only use `[A-Za-z0-9._-]`.

With both rules, the file on disk decides which rule a domain belongs to, in any locale: `messages+intl-icu.en.yaml` makes
`messages` an ICU domain, and pull writes it only in that style. A domain with no file yet (new in Translify) goes to the
first Symfony rule in `files`. A domain on disk in both styles is an error that names both files, raised before any
request; it is the same case the `init` note warns about.

`jsonStyle` picks the layout and defaults to `flat` for the Symfony dialects: `flat` is what `translation:extract` writes
(`home.title: …` at the top level), `nested` is what `--as-tree` writes at full depth (`home:` with `title:` below it).
Set the one your project uses; pull then writes it and push reads either.

`translify init` looks in `translations/` of a Symfony app (a `composer.json` or `symfony.lock` beside it) at the repo root
or up to two folders below it, and writes a `symfony` rule for the legacy files and a `symfony-icu` rule for the `+intl-icu`
files. Two cases end in a note instead of a rule:

- A domain that has both styles (`messages.en.yaml` and `messages+intl-icu.en.yaml`): the ICU rule is written and the
  note tells you to move the legacy messages into the ICU file or change the rule.
- A domain outside the namespace grammar (lowercase letters, digits and `-`), such as `EasyAdminBundle.en.yaml`: the
  note proposes a rule with a fixed namespace, which you add by hand:

```json
{ "pattern": "translations/EasyAdminBundle.{locale}.yaml", "format": "yaml", "yamlDialect": "symfony", "namespace": "easy-admin-bundle" }
```

Workflow:

1. `translify push` sends the default-locale files and any other locale file you already have.
2. Translate in Translify.
3. `translify pull` writes the other locale files. Symfony falls back to the default locale for a missing key, so
   untranslated keys are left out.

What `pull` writes in the legacy style (the ICU style writes the stored ICU text as it is):

| Translify value | Written |
|---|---|
| `Hello, {name}` | `key: Hello, %name%` |
| `Total: {amount, number}` | `key: 'Total: %amount%'` |
| `{count, plural, one {# item} other {# items}}` | `key: '%count% item|%count% items'` |
| `{count, plural, =0 {None} one {# item} other {# items}}` | `key: '{0} None|%count% item|%count% items'` |
| `%user.name%` or `%%` in the text | written as they are, literal text |
| `home.title` | flat: `home.title: …`; nested: `home:` with `title:` below it |
| a description | `# …` on the line directly above the key, in the default-locale file only |

Plural segments are positional, one per Symfony slot of the locale: English and French have two (`one`, `other`), Russian
three (`one`, `few`, `many`), Japanese, Chinese and Turkish one. Exact branches come first (`=0` is `{0} …`, `=1` is
`{1} …`) and `#` is `%count%`. Categories Symfony cannot select are dropped on pull: `other` on Russian, Ukrainian,
Belarusian and Polish, `two` on Hebrew, `one` on Turkish. A plural whose source has an `=1` branch writes `other`'s text
into the `one` slot when the source has no `one` category (the idiomatic `{1}` form), so
`{0} None|{1} One|]1,Inf[ %count% items` comes back as `{0} None|{1} One|%count% items|%count% items`.

Output is byte-identical to Symfony's `Yaml::dump`: 4-space indent, no line folding, single or double quotes as
symfony/yaml chooses, `{  }` for a namespace with no keys, a trailing newline. Keys are sorted bytewise at every level, and,
in the `nested` layout, a level below the top level whose keys are exactly `0` to `n-1` is written as a sequence. Symfony
itself keeps catalogue order, and `translation:extract --sort=asc` uses PHP's `ksort`; neither is emulated, so
`translation:extract` can reorder a pulled file.
`translation:extract --force` also rewrites files without comments, so descriptions live in Translify once pushed.

The first `pull` normalizes the files once (quoting, sorting, and the repeated `one` slot above); commit them before
relying on `status` in CI. After that a pull rewrites nothing that did not change, and a pulled file pushed back
unchanged is `0 updated`, with no revision and no demotion, keys created elsewhere included.

What `push` reads as a plural: a value with at least one `|` that is not part of `||` (`||` is a literal pipe); then a
segment starting with an interval (`{0}`, `[2,Inf]`, `]1,Inf[`) or `%count%` anywhere makes it a plural.
`Login | Register` stays text. Inside a plural:

- `{n}` becomes an exact branch.
- An interval that is unbounded above and includes every integer from 2 (`]1,Inf[`, `[2,Inf]`, `]0,Inf[`, `[0,Inf[`)
  becomes `other`.
- Any other interval, a set, a second range, or an `{n}` written after a range that already covers `n` is the row error
  `unsupportedPlural`.
- Positional segments must match the locale's slot count. A `word:` label on a positional segment is dropped, as Symfony
  drops it. A segment whose own text starts with `word:` or an interval is written unchanged on pull and misread on push,
  the same as Symfony's runtime does.
- Under a key whose source is a plural, a target with no pipe (`りんご`) is stored as a one-branch plural, and
  `item|items` is read positionally.

Other push rules: `%name%` becomes `{name}`, other text is ICU-escaped, and keys from a Symfony file are always ICU, so
`100%d off` is text, never printf. `null`, `~`, empty and `''` values are skipped with one warning per file (`N empty
value(s) in <locale>/<namespace> skipped; Symfony will fall back to the default locale`). Numbers, booleans and dates
(anything symfony/yaml would type: `10`, `true`, `2026-01-01`) are the row error `nonStringLeaf`: quote them. `!!str` is read; any other tag
(`!php/const`) is `unsupportedElement`. A value written as a bare `-` or `- a` fails the file (`File is not valid YAML
(line N)`) even though Symfony reads it as text: quote it. Comments directly above a key in the default-locale file become
its description. Other row errors: `invalidKey` (sentence ids such as `'Welcome to our site'` are refused), `duplicateKey` (a
dotted key next to the same nested path), `invalidIcu` (ICU dialect).

Not supported in this version (the pull is refused with `YAML_UNSUPPORTED`, exit 6, the output lists the cells and why):
for the legacy dialect, a text with a bare `|` that push would read back as a plural, because it holds `%count%` or an
interval-looking segment (`literalPipe`; use the ICU dialect or reword), plus `select`, `offset`, text around a plural, two
or nested plurals, a plural not on `count`, formatted arguments other than `number`, an argument name outside
`[A-Za-z0-9_]`, a target whose shape differs from the source, invalid ICU (`invalidIcu`), and keys created elsewhere whose
placeholders are printf or i18next. The ICU dialect refuses only keys that are not ICU and invalid ICU.

Not supported by the rule shape: a domain outside the namespace grammar needs a fixed `namespace` (see `init` above), and
a domain cannot be both legacy and ICU in one project.

## `translify.json` reference

`translify.json` lives in the repository root; every command reads it from the current directory. The
[JSON schema](schema/translify.schema.json) gives editors completion and validation through `$schema`. Unknown
fields are refused, and so is any field whose name contains `key`, `secret` or `token`: keys never go in this file. A
command that finds `translify.json` empty, half written or briefly unreadable (for example while `translify init`
overwrites it) reads it again up to three times, 100 ms apart, before it fails; a missing file fails at once, and a file that stays unreadable fails as before after those reads.

| Field | Type | Required | Description |
|---|---|---|---|
| `$schema` | string | no | Schema URL for editor support. Ignored by the CLI. |
| `apiUrl` | URL | yes | The Translify API base, ending in `/api`, e.g. `https://translify.tommasofeltrin.work/api`. |
| `files` | array | yes | One rule per kind of translation file. Each rule has the fields below. |
| `files[].pattern` | string | yes | Path relative to `translify.json`, with `/` separators. Must contain `{locale}` once and may contain `{namespace}` once (not for `strings`, `stringsdict` or `yaml` with `rails`), e.g. `locales/{locale}/{namespace}.json`. |
| `files[].format` | `json` \| `xliff` \| `arb` \| `android` \| `strings` \| `stringsdict` \| `yaml` | yes | File format: i18next JSON, XLIFF, Flutter ARB, Android `strings.xml` ([Android (strings.xml)](#android-stringsxml)), iOS `.strings` / `.stringsdict` ([iOS (.strings / .stringsdict)](#ios-strings--stringsdict)) Rails YAML ([Rails (YAML)](#rails-yaml)) or Symfony YAML ([Symfony (YAML)](#symfony-yaml)). |
| `files[].namespace` | string | when the pattern has no `{namespace}`, and always for `arb`, `android`, `strings`, `stringsdict` and `yaml` with `rails` | Fixed namespace for every file the rule matches. Lowercase kebab-case, at most 64 characters. |
| `files[].jsonStyle` | `nested` \| `flat` | no | Only for `json` and for `yaml` with a Symfony dialect. For `json`, `nested` (the default) writes `{ "a": { "b": "…" } }`, `flat` writes `{ "a.b": "…" }`. For Symfony YAML the default is `flat` (what `translation:extract` writes) and `nested` is `--as-tree` ([Symfony (YAML)](#symfony-yaml)). |
| `files[].xliffDialect` | `angular` \| `xcode` | no | Only for `xliff`. `angular` writes `@angular/localize` placeholders on pull and reads `ng extract-i18n` output on push ([Angular (XLIFF)](#angular-xliff)); `xcode` writes XLIFF 1.2 for String Catalogs and reads `xcodebuild -exportLocalizations` output ([Xcode (XLIFF)](#xcode-xliff)). |
| `files[].xliffOriginal` | string | with `xliffDialect: "xcode"` | The String Catalog path Xcode knows, e.g. `Sources/App/Localizable.xcstrings`; written to `<file original>`. Xcode imports nothing when it does not match the project. Only with `xcode`. |
| `files[].yamlDialect` | `rails` \| `symfony` \| `symfony-icu` | with `format: "yaml"` | Required with `yaml`, refused otherwise. `rails`: Rails i18n YAML, normalized like `i18n-tasks normalize` ([Rails (YAML)](#rails-yaml)). `symfony`: legacy `<domain>.<locale>.yaml` with `%name%` and pipe plurals ([Symfony (YAML)](#symfony-yaml)). `symfony-icu`: `<domain>+intl-icu.<locale>.yaml`, ICU verbatim ([Symfony (YAML)](#symfony-yaml)). |
| `locales` | object | no | Maps a locale name on disk to a Translify locale code, e.g. `{ "en_US": "en-US" }`. Unmapped names pass through unchanged. Two names may not map to the same code, and a target may not itself be a mapped name. The map renames files only: an XLIFF's `trgLang` (2.0) or `target-language` (1.2), when present, must be the Translify code itself, or `push` is refused with `File targets it but it-IT was requested`. |

Each file must be matched by one rule only, and each (locale, namespace) pair must come from one file only;
otherwise the CLI stops before sending anything and names the files involved.

## Commands

| Command | What it does |
|---|---|
| `translify init` | Create `translify.json`: detects i18next, Flutter, Angular, Xcode, Android, Rails and Symfony layouts, asks for your key (interactive, or `--yes`) |
| `translify login` | Store a secret key on this machine (interactive) |
| `translify push` | Upload source and target files; with `--watch`, keep pushing source files as you save them (see [Watch](#watch)) |
| `translify pull` | Download translation files |
| `translify status` | Exit 1 if local files differ from Translify |
| `translify lint` | Exit 6 if translations in Translify have placeholder errors (or too many warnings) |
| `translify publish <env>` | Publish an environment, e.g. `production` |
| `translify get <key> [locale]` | Read one key from Translify: every locale, or one raw value (see [Single keys](#single-keys)) |
| `translify set <key> <locale> <value>` | Write one translation to Translify and patch the local JSON file (see [Single keys](#single-keys)) |

Options:

- `init`: `-y/--yes` (no prompts: every detected rule, the suggested locale map, the key from `TRANSLIFY_SECRET_KEY` or a previous login; fails instead of overwriting), `--api-url <url>`
- `push`: `--dry-run`, `--overwrite-targets`, `--prune`, `-y/--yes`, `--namespace <ns>`, `--status <draft|needs-review|approved>`, `--watch`, `--debounce <ms>` (with `--watch`: quiet time before a push, default 2000, minimum 500)
- `pull` and `status`: `--from <working|env:slug>`, `--locale <locale>` (as named on disk), `--namespace <ns>`, `--only-approved`; `pull` locks each file while it writes it (see [set](#set)), `status` writes nothing and takes no lock
- `publish`: `--fail-on-withheld`, `--allow-errors`
- `lint`: `--namespace <ns>`, `--locale <locale>` (as named on disk), `--severity <error|warning>` (only list cells whose worst issue is this severity; counts and the exit code are unaffected), `--max-warnings <n>`
- `get`: `--namespace <ns>`, `--json`
- `set`: `--namespace <ns>`, `--status <draft|needs-review|approved>`, `--no-write` (leave local files alone), `--json`
- `--namespace <ns>` (one namespace; repeat the command for several)
- `--json` on `push`, `pull`, `status`, `publish`, `lint`, `get` and `set`: machine-readable output on stdout
- Names, messages and values that come from Translify (keys, namespaces, locales, warnings, error messages, the `get` table, the files `pull` lists) are printed with control characters shown as escapes (`\x1b`, `\n`), so nothing stored in a project can recolour or rewrite your terminal output. `--json` output and a value printed by `translify get <key> <locale>` are left exactly as stored.
- `--debug` (global): print error details and stack traces

## Single keys

`translify get` reads one key from Translify and `translify set` writes one translation, without a full pull or push. Use them for a typo fix, a quick lookup in a script, or a new key you want to try. `get` needs a key with the `PULL` scope, `set` one with `PUSH`.

### get

```sh
translify get checkout.promo.title        # every locale
translify get checkout.promo.title fr     # one raw value
```

Without a locale it prints a table of every enabled locale (the default locale first), with each cell's status, its worst placeholder issue (`error` or `warning`, blank when clean) and its value. Statuses are the server's (`APPROVED`, `NEEDS_REVIEW`, `DRAFT`, `-` for an empty cell) and cells come in the server's order: default locale first, then by locale code. A carriage return, newline or tab in a value is shown as `\r`, `\n` or `\t`, and an empty cell as `(empty)`:

```
Namespace: app
Key:       checkout.promo.title

LOCALE  STATUS        ISSUES   VALUE
en      APPROVED               Save {percent}% today
de      NEEDS_REVIEW  warning  Sparen Sie heute {percent}%
es      -                      (empty)
fr      NEEDS_REVIEW           Économisez {percent}% aujourd'hui
```

With a locale it prints the raw value and nothing else (no trailing decoration), so it is safe to embed in a script. The locale is named as on disk, like `--locale` on `pull`. An empty cell prints `No <locale> translation for <key>.` on stderr and exits 1; a locale the project has not enabled exits 1 with `Locale <x> is not an enabled locale of this project.`

```sh
echo "Title: $(translify get checkout.promo.title en)"
```

`--json` prints the server's answer (`namespace`, `key`, `description`, `cells[]` with `locale`, `isDefault`, `value`, `status`, `issueSeverity`), also when a locale is given (on an empty cell it prints the JSON and still exits 1):

```sh
translify get checkout.promo.title --json | jq -r '.cells[] | select(.locale=="fr") | .status'
```

### set

```sh
translify set checkout.promo.title fr "Économisez {percent}% aujourd'hui"   # fix a typo
translify set checkout.promo.banner en "Free shipping" --namespace app      # a new key, from the source locale
```

`set` writes the translation to Translify first, then patches your local file (see below), and prints one line such as `Updated checkout.promo.title (fr) in namespace app. Status: needs-review.` (`Created` for a new key, `Restored` for one brought back from the trash, `Unchanged` when the value was already there). Placeholder problems are listed as `warning:` lines, and the output notes when approved translations went back to review because the source text changed.

- **A new key must be set in the source locale first.** Setting a new key straight in a target locale is refused with `Set its source text (<locale>) first.`, whether or not you pass `--namespace`. Set the source text, then the other locales.
- **Namespace.** `--namespace <ns>` wins; else the one namespace your `translify.json` rules name (when every rule has the same fixed `namespace`); else the server looks the key up. A key that exists in several namespaces is refused, and the error lists them. A new key with no namespace to land in is refused: pass `--namespace`.
- **The value is sent exactly as your shell passes it.** Quoting is your shell's job: `$`, backticks and `!` may be expanded inside double quotes. Escape quotes you want in the text, as in `translify set auth.login en "Press \"Enter\""`.
- **A value starting with `-`** is read as an option unless you put the options first and `--` before the value: `translify set discount.label en --no-write -- "-5%"`. Options placed after `--` are taken as more arguments and rejected.
- **A value from stdin:** pass `-` as the value and pipe the text in. One trailing newline is dropped; nothing else is changed.

  ```sh
  printf '%s' "$TEXT" | translify set auth.login en -
  ```

- An empty value is refused: clearing a translation is done in Translify.
- **Rate limit.** The server allows 120 requests per minute per secret key. When it answers `RATE_LIMITED` the CLI waits (honouring `Retry-After`, at most 60 seconds per wait) and retries up to 3 times, then gives up with exit code 4. A project with an Android rule, or with locale aliases and a YAML rule, spends one extra request per `set` to look up the project's locales (two when that lookup fails before the write and is tried again after it), so count on about 60 `set` commands per minute there. A script that sets hundreds of keys will be slowed down by this; use `translify push` for bulk changes.
- **Several `set` commands at once are safe**, also on the same file (`xargs -P`, a parallel CI step): each one holds a lock on the file for its whole request (from re-checking the file, through the Translify write, to the local write), so no entry is lost. The lock is a small file in a folder of your own inside the system temp folder (`translify-<uid>`; `translify-locks` on Windows, where the temp folder is already per user), never in your project. If that folder name is taken by someone else on a shared machine, the locks go to your cache folder instead (`~/.cache/translify/locks`, or `%LOCALAPPDATA%\translify\locks`). Either way it only works between processes that share that folder: two containers writing one mounted project, or runs with a different `TMPDIR`, do not see each other's lock and must not run `set` on the same file at once. A `set` waits for another process that holds the lock for as long as that process is still working, up to about 3 minutes (the longest one request may take, plus a margin). Only when it still cannot get the lock then does it send the request without it; it then leaves the file alone, says so and exits 0 (`--json`: `"reason": "busy"`); run `translify pull` to sync it. A `set` that Translify rate-limits (429) waits with the lock released, then takes the lock again and checks the file again before it retries, so it never holds up a `push` or another `set` while it waits. A lock older than 5 seconds is taken to belong to a process that died and is taken over; a `set` that was merely stalled that long (a suspended process, a hung disk) notices it lost its turn and reports `busy` the same way instead of writing over the newer text. `pull` takes the same lock while it writes each file, so a `set` waits for it; a file whose lock `pull` cannot get within about 3 minutes (while the process holding it keeps working) is left alone and named (`warning: … not updated`), the other files are still written, and `pull` exits 1 (`--json`: listed in `summary.busy`). If a `set` changes a JSON file while `pull` runs, `pull` asks Translify again for that file before writing it, so the entry stays; a file that is still changing after two such re-asks, or that cannot be asked for again, is left alone and named the same way (`warning: … kept changing …` or `… could not be asked for again (<reason>) …`, `not updated`, exit 1, listed in `summary.busy`). An `env:` or `--only-approved` pull still writes what it asked for, so an unpublished or unapproved `set` value is not kept there. CLI 0.13.4 kept its lock straight in the temp folder; from 0.13.6 on the CLI takes that lock as well, so the two take turns when both run on one file (a stale `npx` cache beside a global install). 0.13.5 does not, and must not be run beside 0.13.4 on the same file. The rate limit above still applies, so parallel `set` is not faster than `push` for bulk changes.
- **`push` beside `set`.** A `push`, a `pull` or another `set` waits for the lock of the file a running `set` holds (every JSON file of the locale when the namespace is not known before the request), for as long as that `set` is still working (up to about 3 minutes) before going ahead. A `set` that cannot get the lock within that time still sends the request to Translify; only the local file is reported busy. A `push` that cannot get a file's lock in that time reads the file anyway and says so on stderr (`warning: <path> was read without its lock (another translify process held it); a set running at the same time may be overwritten.`); `push --watch` instead skips that file for this pass (`… cannot be read (another translify process holds its lock) …`) and pushes it once it can read it under its lock. When the lock cannot be set up at all (the temp folder is full or read-only), files are read without it and both say so (`… was read without its lock (the lock could not be set up: <reason>) …`; watch says it once). This only holds when every CLI involved is 0.16.0 or newer: an older or cached `npx` `set` locks the file only around its local write, not across its request, and CLI 0.13.4 takes only its old lock. `push` reads each file under its lock and, with a Translify server from v0.33.0, keeps any translation changed in Translify after the push started instead of overwriting it (`N kept (changed in Translify while this push ran)`, one warning per namespace, `keptNewer` per locale in `--json`). `push --watch` asks the server for its time on every pass. An older server, which does not answer with its time, behaves as before: nothing is kept. Web app edits made while a push is writing are best effort: they can still be overwritten.
- **Files are replaced, not rewritten.** `set`, `pull` and `init` write a temp file named `.<file>.<pid>.<random>.tmp` beside the target and rename it over the file, so a crash never leaves half a file. If a run is killed at that instant the temp file stays behind; `set` removes such leftovers of the same file once they are an hour old, and they are safe to delete. Where the folder or mount does not allow this (a file mounted on its own into a container, a folder that takes no new files) the file is written in place, and so is a file that has a second hard link (by `pull` as well: every name of the file keeps the same content, snapshots made with hard links included). A replaced file keeps its permission bits but not its owner, ACLs or extended attributes. `set`, `pull` and `init` flush the file to disk before the rename (a few milliseconds per file written).

#### Review

Like `push`, a target-locale translation lands as **needs-review** when the project has **Require review** on, and approved otherwise; the source locale is always approved. `--status draft`, `--status needs-review` or `--status approved` picks the status explicitly (the same `REVIEW_DISABLED` refusal applies as for `push`). With review on, an `--status approved` request for a translation with placeholder errors lands `needs-review`, and the output says so.

#### Local files

Before sending anything, `set` checks that the local JSON file can take the entry. When it cannot, the command stops with exit code 1: nothing is sent to Translify and nothing is written, so the server and the file never end up out of step. It refuses when:

- the file is not valid JSON (fix it, or run `translify pull`), or cannot be read at all (a folder at that path, no permission); a file that looks broken is read again while holding the file's lock, so a file another `set` or a `pull` is writing is waited for, not refused; if the process holding the lock keeps it for about 3 minutes, `set` stops and says the file is being written;
- a value sits on the key's path in a nested file (a key `a.b` when `a` is a string, or `a.b` is an object): a nested JSON file cannot hold both. Set `"jsonStyle": "flat"` on that files rule to keep both keys;
- a name appears twice on the key's path (JSON keeps only the last), or the key is present both dotted and, further down the file, nested under a number-like name (`"1.x"`, then `"1": { "x": … }`; the server reads the number-like name first, so which copy counts differs): fix the file.

The locale you type is matched to the folders on disk without regard to case, before the request as well as for the local write: `set <key> pt-br` with a `pt-BR/` folder checks and locks that folder's file.

With `--json` a refusal also prints `{ "response": null, "file": { "path", "action": "skipped", "reason" } }` on stdout (`reason` is `invalid`, `blocked`, `ambiguous`, `busy` or `io`); the message still goes to stderr. When the namespace was not named and the file is simply the only one for that locale, the message adds a hint to pass `--namespace`, in case the key belongs to a namespace with no file here.

`--no-write` skips the check and updates Translify only. A `--no-write` value reaches local files with the next `translify pull`; a `pull` already running when it lands may or may not include it. If the files cannot be looked up at all before the request, `set` says on stderr that the local file was not checked and carries on. The check needs to know the file: when neither `--namespace` nor the config names the namespace and several files exist for the locale, it is skipped and the same problem is reported after the write instead (see below).

After the server accepts the write, `set` updates the file for that locale and namespace, unless you pass `--no-write`:

- Only rules with `"format": "json"` are patched. For any other format `set` prints a hint to run `translify pull` and touches nothing; when no rule covers the locale and namespace it prints `No files rule covers <locale>/<namespace>; nothing written locally.`
- A path that resolves outside the project directory is refused (`Refusing to write <path>: it resolves outside the project directory.`), as in `pull`, and nothing is written. The same goes for a server answer for another locale or namespace than the one you asked for.
- The existing entry is replaced in place, leaving the rest of the file as it was. A new entry is inserted: with `"jsonStyle": "nested"` (the default) missing parent objects are created, with `"flat"` one dotted key is added. The entry goes in sorted position when the file is already sorted the way `pull` writes it, else at the end of its object.
- A file that does not exist yet is created, with its folders. It holds only that one key: run `translify pull` for the whole file.
- A local problem found after the write (the check was skipped, the file changed in the meantime, or it could not be written) never fails the command: the server already holds the write, so `set` exits 0 and says what happened. `--json` prints `{ "response": …, "file": { "path", "action", "reason"? } }` so a script can see what happened to the file.

## Watch

`translify push --watch` keeps running and pushes your source files as you save them, so a key you add while coding is in Translify a moment later. It needs a key with the `PUSH` scope.

```sh
translify push --watch
```

```
Watching 3 source file(s) (en) in 2 namespace(s). Ctrl-C to stop.
12:04:02 pushed 2 namespace(s): 0 created, 0 updated, 240 unchanged
12:04:31 app: 2 created, 1 updated
         2 key(s) in Translify are not in your source files (app). Run translify push --prune when done.
```

- **What it pushes.** Only the files of the project's default locale (the source). It pushes everything once at the start, then, 2000 ms after the last save, the namespace whose file changed, one request per namespace. `--debounce <ms>` changes the quiet time (minimum 500). A file saved with the same content sends nothing. `--namespace <ns>` narrows the watch to one namespace.
- **What it never does.** It never pushes target-locale files (bring translations down with `translify pull`), never archives a key and never overwrites a translation. `--watch` is refused together with `--prune`, `--overwrite-targets`, `--dry-run` or `--json`.
- **Leftover keys.** A key you saved and then renamed or removed stays in Translify. The watch tells you how many keys are not in your source files whenever that number changes; run `translify push --prune` when you are done to review and trash them.
- **Review.** With "Require review" on, every pushed save that changes an existing source text sends its approved translations back to review, as any push does. A half-written sentence saved to disk counts. Raise `--debounce` if your editor saves on its own.
- **Errors.** A file the server refuses (invalid JSON, a bad key) is reported and the watch goes on; the next change to that file tries again. After a plan limit or a push that is too large, change the file or restart the watch. A network or server problem is retried by itself (`Retrying in 2 s.`, then 5, 15 and every 30), and never holds back another namespace. A source file that cannot be read is named once and pushed when it can be. A key that is invalid, revoked or lacks the scope, an archived project, a CLI that is too old, or a changed default locale end the watch with the exit code a plain push uses.
- **Branches.** The watch pushes whatever is on disk. Switching branch or stashing while it runs pushes that branch's source text, and with review on sends approved translations back to review. Stop it first.
- **Stopping.** Ctrl-C lets a request already on its way finish, then exits 0. Press it again to leave at once (exit 130).
- The watch polls the files twice a second instead of relying on file-system events, so it also works in Docker and on network drives.

## Conflict rules

`push` is conservative by default:

- **Source locale: your files win.** Existing source translations are overwritten with what is in the file.
- **Target locales: Translify fills only the gaps.** Keys that already have a translation are left alone and counted as skipped.
- `--overwrite-targets` also overwrites existing target translations.
- `--prune` moves keys that no longer exist in your source files to the Translify trash, together with their translations. They can be restored for 30 days. See [Prune safety](#prune-safety).
- **Edits made while the push runs are kept.** `push` asks Translify for its time before it reads your files. With a server from v0.33.0, a translation changed in Translify at or after that moment is kept instead of overwritten, counted as `kept` on the locale line (and on the line a `--watch` starts with), listed in one warning per namespace and as `keptNewer` in `--json` (per locale, and the total in `summary`). If Translify cannot be asked for its time (the request fails), the push stops before it reads or sends anything. `--prune` never trashes a key created or changed while the push ran. A server refuses a start time older than 24 hours (400): a `--prune` or `--overwrite-targets` confirmation left open for more than a day makes the real push fail; run the push again.
- `--yes` skips the confirmation prompt for the two destructive flags. Without a terminal and without `--yes`, a destructive push is refused and nothing changes.
- `--dry-run` shows the effect of any combination and writes nothing.

## Prune safety

`translify push --prune` is the only command that removes keys. It never deletes on the spot: it archives them. What
it archives, and what stops it:

- **Only the namespaces in this push.** A key is an orphan when its namespace is in the push and its source file no
  longer has it. Namespaces you did not push (another rule, another repository, `--namespace` left them out) are never
  touched.
- **Archived, not deleted.** A pruned key goes to the trash in Translify, with its translations and their history.
  It is deleted for good 30 days later. Until then, restore it from the trash on the project's Translations tab, or
  push a source file that names it again: the push restores it in place and reports it as restored.
- **Live keys too.** A key that is live in an environment is archived like any other, but the
  environment keeps serving it until its next publish, which drops it. Restore it before then if it should stay.
- **Never a whole namespace by accident.** If a source file in the push has no entries, the push is refused
  (`VALIDATION_FAILED` with `emptySourcePrune`) instead of archiving every key in that namespace. Emptying a namespace
  is done in the Translify web app.
- **Exactly the list you confirmed.** The CLI always runs a dry run first, shows the keys it would archive and asks
  for confirmation. The real push sends a digest of that list; if the server's list differs by then (keys added,
  removed, archived or restored in between), it refuses with `ORPHANS_CHANGED` and writes nothing. A server too old to return
  the digest makes `--prune` refuse.
- **No silent prune in CI.** Without a terminal, `--prune` is refused unless you pass `--yes`.
- **Atomic.** The whole push, archives and restores included, is one transaction: if anything fails, nothing is written.

`--yes` confirms whatever that run's dry run lists, so in CI review the list before it runs unattended. One way:
show the orphans on pull requests and prune on `main`.

```yaml
# on pull_request: list what a prune would archive, change nothing
- run: npx translify push --prune --dry-run
  env:
    TRANSLIFY_SECRET_KEY: ${{ secrets.TRANSLIFY_SECRET_KEY }}

# on push to main: prune for real
- run: npx translify push --prune --yes
  env:
    TRANSLIFY_SECRET_KEY: ${{ secrets.TRANSLIFY_SECRET_KEY }}
```

## Review

When the project has **Require review** turned on in Translify:

- `push` lands target-locale translations it writes as **needs review**. `--status draft` or `--status needs-review` picks the status explicitly, and `--status approved` approves them as they land. The source file is always approved. Each locale row shows the status its cells landed in, and the output counts approved translations that went back to review because this push changed their source text.
- Without review, `push` approves everything it writes, and `--status draft` / `--status needs-review` are refused (`REVIEW_DISABLED`).
- `publish` to an environment with **Publish approved text only** ships the last approved text of each translation. The output adds how many translations were **carried over** (the approved text went out instead of a newer, unapproved edit) and how many were **withheld** (never approved, so left out). Publishing still succeeds; `--fail-on-withheld` exits 5 when anything was withheld, for pipelines that must ship everything reviewed.
- `publish` refuses when a translation that would go live has a placeholder error (a missing or extra placeholder, invalid ICU, a printf type mismatch). Nothing is published, the refused translations are listed like `lint` lists them, and the command exits 6. Warnings never block. On an environment with **Publish approved text only**, only approved translations count: one carried over from its last approved text never blocks. `--allow-errors` publishes anyway and reports how many went out with errors; the publish is recorded in the activity log with the override.
- `pull --only-approved` writes the approved text from the working copy and leaves out translations that were never approved, for building a release bundle without publishing. `status --only-approved` compares against the same. It works with `--from working` only: environments already apply the gate.

## Webhooks

A project's admins can add webhooks under **Integrations**. Translify calls them with `publication.created` every time
an environment's live batch changes: a publish, a rollback or an unpublish (`batch.kind` says which). A publish whose
result is identical to what is live emits nothing. `ping` is the test event, sent by "Send test" and by the
verification dispatch that saves a GitHub webhook.

Deliveries are made by a worker, not by the request that published: five attempts, waiting 1 minute, 5 minutes,
30 minutes and 2 hours between them, then the delivery is `DEAD` and can be resent from the app. The log keeps 30
days. The delivery id is the same on every attempt (`X-Translify-Delivery` and the payload's `id`), so a receiver that
answers slowly and gets the retry can dedupe on it. Answer 2xx as soon as the request is accepted and do the work
afterwards; the sender waits 10 seconds.

### Payload

```json
{
  "id": "<delivery id>",
  "event": "publication.created",
  "createdAt": "2026-10-25T14:02:11.000Z",
  "project": { "id": "…", "slug": "shop", "name": "Shop" },
  "environment": { "id": "…", "slug": "production", "name": "Production", "requireApproved": true },
  "batch": {
    "id": "…", "seq": 41, "kind": "PUBLISH",
    "publishedCount": 1280, "addedCount": 3, "changedCount": 14, "removedCount": 0,
    "withheldCount": 0, "errorCount": 0
  },
  "actor": { "type": "user", "id": "…", "name": "Anna Rossi" }
}
```

`addedCount`, `changedCount` and `removedCount` are the batch's diff against the previous live batch: a first publish
has everything in `addedCount`; an `UNPUBLISH` has `publishedCount: 0` and everything that went offline in
`removedCount`. "Did anything change" is the sum of the three. `withheldCount` is what a `requireApproved` gate kept
back, `errorCount` the cells that went live with placeholder errors (a publish with `--allow-errors` or the app's
"publish anyway", or a rollback, which skips the gate). `actor.type` is `user`, `apiKey`
(a CLI publish; `name` is the key's name) or `system`. A `ping` carries `id`, `event`, `createdAt`, `project` and
`webhook { id, target, destination }` only.

### Verify a delivery

Generic webhooks `POST` the payload as `application/json` to an `https://` URL on a public host, with:

| Header | Value |
| --- | --- |
| `X-Translify-Event` | `publication.created` or `ping` |
| `X-Translify-Delivery` | the delivery id, identical on every attempt |
| `X-Translify-Timestamp` | unix seconds when the attempt was sent |
| `X-Translify-Signature` | `v1=<hex hmac-sha256(secret, "<timestamp>.<body>")>` |
| `User-Agent` | `translify-webhooks/1` |

The signing secret is shown once when the webhook is created: a generated `whsec_…`, or the 16 to 255 characters you
supplied. Verify over the raw body, compare in constant time and refuse a timestamp more than 300 s (5 minutes) away
from now:

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

export function verify(rawBody, headers, secret) {
  const timestamp = Number(headers['x-translify-timestamp']);
  if (!Number.isFinite(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > 300) return false;
  const expected = `v1=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`;
  const given = Buffer.from(String(headers['x-translify-signature'] ?? ''));
  const wanted = Buffer.from(expected);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}
```

### GitHub

A webhook with the **GitHub** target sends a
[`repository_dispatch`](https://docs.github.com/en/rest/repos/repos#create-a-repository-dispatch-event) instead:
`POST https://api.github.com/repos/<owner>/<repo>/dispatches` with `event_type` `translify.publication` (or
`translify.ping`) and the payload above as `client_payload`. No signature: GitHub authenticates the token.

The token is a fine-grained personal access token with **Contents: Read and write** on that one repository (that is
the permission `repository_dispatch` needs). Translify verifies it with a `translify.ping` dispatch before saving and
refuses a token or repository GitHub rejects; the expiry GitHub reports is shown in the list from 14 days out.

[`recipes/github-actions/translify-pull-on-publish.yml`](https://github.com/chesterbrains/translify-cli/blob/main/recipes/github-actions/translify-pull-on-publish.yml)
is the workflow that closes the loop: on `translify.publication` it runs `translify pull --from env:<slug>` for the
environment in the payload, commits, opens a pull request whose body carries the publish summary (batch, counts,
actor), runs the build step you add and merges. Three things to set after copying it: the repository setting **Allow
GitHub Actions to create and approve pull requests** (Settings → Actions → General; without it the job token cannot
open the PR); the environment the repository follows, a literal in the job's `if:`, with the webhook limited to that
environment in Translify since every environment pulls into the same files; and your build in the commented Build
step, so a pull that does not compile leaves the pull request open instead of merging. The workflow builds and merges
inside the same run because a pull request opened with `GITHUB_TOKEN` never triggers other workflows; a protected
default branch needs the Merge step removed or a bypass for the token. The
[translify-examples](https://github.com/chesterbrains/translify-examples/blob/main/.github/workflows/translify-pull-on-publish.yml)
repository runs this workflow against the demo project.

## CI (GitHub Actions)

Store the key in the repository secrets as `TRANSLIFY_SECRET_KEY`. Three ready-made workflows live in
[`recipes/github-actions/`](https://github.com/chesterbrains/translify-cli/tree/main/recipes/github-actions); copy the
one you need to `.github/workflows/` as it is.

- [`translify-push.yml`](https://github.com/chesterbrains/translify-cli/blob/main/recipes/github-actions/translify-push.yml)
  runs `push --dry-run` on every pull request and keeps its output in one comment on the PR, updated on each push to the
  branch (a refused push lands there too and fails the job); on `main` it pushes for real, with an optional `publish`
  step. Key scope: `PUSH` (and `PUBLISH` for the optional step). Pull requests from forks are skipped: they have no
  access to secrets.
- [`translify-release.yml`](https://github.com/chesterbrains/translify-cli/blob/main/recipes/github-actions/translify-release.yml)
  is for apps that bundle translations at build time: `lint`, then `pull`, your build, then `publish` to the environment
  chosen in the Actions tab (or on a tag). Key scopes: `PULL` and `PUBLISH`.
- [`translify-pull-on-publish.yml`](https://github.com/chesterbrains/translify-cli/blob/main/recipes/github-actions/translify-pull-on-publish.yml)
  runs when Translify's GitHub webhook announces a publish: `pull --from env:<slug>` for the published environment,
  commit, a pull request with the publish summary, your build, merge. Key scope: `PULL`. Setup in [Webhooks](#webhooks).

All three use `npx -y translify`, so they follow every 0.x release; pin a version (`npx -y @chesterbrains/translify-cli@0.16`) if a breaking
release must not turn the workflow red on its own.

Fail a pull request when local files drift from Translify:

```yaml
- run: npx -y translify status
  env:
    TRANSLIFY_SECRET_KEY: ${{ secrets.TRANSLIFY_SECRET_KEY }}
```

Fail CI when translations in Translify have placeholder errors:

```yaml
- run: npx -y translify lint --max-warnings 0
  env:
    TRANSLIFY_SECRET_KEY: ${{ secrets.TRANSLIFY_SECRET_KEY }}
```

`lint` checks what is stored in Translify, not your local files; run it after `push`, or before `pull`/`publish` on deploy.
It covers what this repository pulls: only the namespaces of fixed-`namespace` rules, or the whole
project when a rule uses `{namespace}`. It needs a key with the `pull` scope.

`lint` also lists **keys that are also the path above other keys** (`cart` beside `cart.title`). Translify stores both and a flat
file holds both, but a nested file cannot: a nested JSON `pull` writes one and drops the other, a Rails YAML `pull` refuses. The
list appears only for namespaces that a nested JSON or Rails YAML rule of this repository writes (a namespace that a
fixed-`namespace` rule owns is judged by that rule, as in `pull`), with what to do about it (set
`"jsonStyle": "flat"`, or rename one key). It is information only: it is never counted as an error or a warning and never changes
the exit code, `--max-warnings 0` included. `--json` always carries it, as `response.keyConflicts` (`{ namespace, key, below,
belowCount }`, at most 200 entries and 20 names each, `keyConflictsTruncated`) and `summary.keyConflicts` (both for every
namespace linted, whatever the rules). `push` prints a warning
when it adds a key that forms such a pair. Needs a Translify server that reports them; an older one simply sends none.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Success |
| 1 | The request or input was rejected, or `status` found drift, or a destructive flag was not confirmed, or `pull` left a file alone because another translify process was writing it or it kept changing |
| 2 | Key problem: invalid, revoked, wrong kind of key, or a missing scope |
| 3 | Plan quota exceeded |
| 4 | Network failure, server error, push too large, CLI too old, transaction conflict, or rate limited after 3 retries |
| 5 | `publish --fail-on-withheld`: the publish went through, but the review gate withheld some translations |
| 6 | Placeholder errors: `lint` found them (or more warnings than `--max-warnings`), `publish` refused because translations with errors would go live, or `pull` refused an Angular/Xcode XLIFF, Android, iOS, Rails YAML or Symfony YAML rule |

The server's error `code` decides the exit code first; the HTTP status is only used for codes the CLI does not know.

## Troubleshooting

| Code | Exit | What to do |
|---|---|---|
| `VALIDATION_FAILED` | 1 | Nothing was written. The output lists `file:line key: reason`; fix those entries and push again. |
| `LOCALE_NOT_FOUND` | 1 | A locale in your files is not enabled in the project. Enable it in Translify, or map it with `locales` in `translify.json`. |
| `NAMESPACE_NOT_FOUND` | 1 | The namespace does not exist in the project. Create it in Translify or fix the `--namespace` / pattern. |
| `VALIDATION_FAILED` with `emptySourcePrune` | 1 | `--prune` was refused because a source file in the push has no entries (it would archive the whole namespace). Push the real source file, or drop `--prune`; emptying a namespace is done in the Translify web app. |
| `JSON_STYLE_REQUIRES_JSON` | 1 | `jsonStyle` only applies to rules with `"format": "json"`. Remove it from the other rules. |
| `BAD_REQUEST` | 1 | The request was malformed. Re-run with `--debug` for the server's message. |
| `ENVIRONMENT_NOT_FOUND` / `ENVIRONMENT_ARCHIVED` | 1 | Check the environment slug passed to `publish` or `--from env:<slug>`, and that it is not archived. |
| `PROJECT_ARCHIVED` | 1 | The project is archived; unarchive it in Translify. |
| `KEY_NOT_FOUND` | 1 | The key does not exist in this project (or is in the trash). Check the name and `--namespace`. |
| `NAMESPACE_AMBIGUOUS` | 1 | The key exists in several namespaces. Re-run with `--namespace <ns>`. |
| `NAMESPACE_REQUIRED` | 1 | The key is new, so say where it lives with `--namespace <ns>`. When the key is in the trash, the message names the namespace to pass. |
| `SOURCE_REQUIRED` | 1 | A new key needs its source-language text first. Set the default locale's text, then the others. |
| `KEY_ARCHIVED` | 1 | The key is in the Translify trash. Restore it there, or set its source text to bring it back. |
| `SECRET_KEY_IN_URL` | 1 | A secret key was sent in a query string. Pass it only via `TRANSLIFY_SECRET_KEY` or `translify login`. |
| `KEY_INVALID` | 2 | The key is not recognised. Check `TRANSLIFY_SECRET_KEY` and `apiUrl`. |
| `KEY_REVOKED` | 2 | Create a new secret key in Translify. |
| `KEY_WRONG_KIND` | 2 | You supplied a non-secret key. The CLI needs an `sk_` key. |
| `SCOPE_MISSING` | 2 | The key lacks the scope named in the message (`PULL`, `PUSH` or `PUBLISH`). Create a key that has it. |
| `QUOTA_EXCEEDED` | 3 | Your plan limit was reached (usually translation keys). Remove keys, or push a smaller set. |
| `PUSH_TOO_LARGE` | 4 | Split the push by namespace: `translify push --namespace <ns>`. |
| `CLI_TOO_OLD` | 4 | Upgrade: `npm i -g @chesterbrains/translify-cli@latest` (or use `npx translify@latest`). |
| `ORPHANS_CHANGED` | 1 | The orphan list changed between the dry run and the real push (keys were added, removed, archived or restored). Nothing was written; run `translify push --prune` again to review the new list. |
| `REVIEW_DISABLED` | 1 | `push --status draft` or `--status needs-review` on a project without review. Turn on **Require review** in the project settings, or drop `--status`. Nothing was written. |
| `APPROVED_ONLY_REQUIRES_WORKING` | 1 | `--only-approved` was combined with `--from env:<slug>`. Pull an environment without it; it already holds only what its gate allowed. |
| `INVALID_CELLS` | 6 | `publish` refused: translations that would go live have placeholder errors. Nothing was published; the output lists them like `lint` does. Fix them in Translify, or re-run with `--allow-errors` to publish anyway (recorded in the activity log). |
| `XLIFF_DIALECT_UNSUPPORTED` | 6 | `pull` refused: a translation cannot be written in the rule's XLIFF dialect (Angular: text beside a plural, nested plurals, number/date formats; Xcode: `select`, `=0`/`offset`, a translation of a different shape; both: printf/i18next keys). Nothing was written; the output lists the cells and why. Split the text, or move the key to a JSON rule. See [Angular (XLIFF)](#angular-xliff) and [Xcode (XLIFF)](#xcode-xliff). |
| `ANDROID_UNSUPPORTED` | 6 | `pull` refused: a translation cannot be written as Android `strings.xml` (`select`, `=0`/`offset`, text around a plural, two or nested plurals, an unknown number format, a translation of a different shape, printf/i18next keys, a key with `-` or a leading digit, a gapped array). Nothing was written; the output lists the cells and why. Split the text, or move the key to a JSON rule. See [Android (strings.xml)](#android-stringsxml). |
| `STRINGS_UNSUPPORTED` | 6 | `pull` refused: a translation cannot be written as iOS `.strings` / `.stringsdict` (`select`, exact matches other than `=0`, `offset`, two or nested plurals, an unknown number format, a translation of a different shape, printf/i18next keys). Nothing was written; the output lists the cells and why. Split the text, or move the key to a JSON rule. See [iOS (.strings / .stringsdict)](#ios-strings--stringsdict). |
| `YAML_UNSUPPORTED` | 6 | `pull` refused: a translation cannot be written as Rails or Symfony YAML. Rails: `select`, exact matches other than `=0`, `offset`, text around a plural, two or nested plurals, a plural not on `count`, an unknown number format, an argument name outside `[A-Za-z0-9_]`, a translation of a different shape, a key that prefixes another (`keyConflict`), a gapped or partly translated list (`arrayGap`), an unparsable raw value (`invalidRaw`), printf/i18next keys created elsewhere. Symfony (legacy dialect): a bare `\|` that push would read back as a plural (`literalPipe`), `select`, `offset`, text around a plural, two or nested plurals, a plural not on `count`, formatted arguments other than `number`, an argument name outside `[A-Za-z0-9_]`, a target whose shape differs from the source, printf/i18next keys created elsewhere, invalid ICU (`invalidIcu`); any `{n}` exact match is accepted, and there is no `keyConflict`, `invalidRaw` or `arrayGap`. Symfony ICU dialect: only non-ICU keys and `invalidIcu`. Nothing was written; the output lists the cells and why. Split the text, or move the key to a JSON rule; the closing hint depends on the reasons (a list gap: translate every item or clear them all; `invalidRaw`: fix the value to the source's kind; `keyConflict`: rename one of the keys; `literalPipe`: use the `symfony-icu` dialect or reword the text). See [Rails (YAML)](#rails-yaml) and [Symfony (YAML)](#symfony-yaml). |
| `TRANSACTION_CONFLICT` | 4 | Another write collided with yours. Retry. |
| `RATE_LIMITED` | 4 | The CLI already retried 3 times, honouring `Retry-After`. Wait a moment and retry. |
| `INTERNAL_ERROR` / `DATABASE_ERROR` / 5xx | 4 | A server problem. Retry shortly; if it persists, re-run with `--debug` and report it. |
| Network error | 4 | `Could not reach <apiUrl>`: check `apiUrl` in `translify.json` and your connection. |
| Request timed out | 4 | A request took longer than 180 s. Retry, or split the push with `--namespace`. |
| `Too many files (N > 500)` | 1 | A push carries at most 500 files. Split it with `--namespace`. |
| `@@locale` does not match | 1 | `@@locale` is optional, but if an `.arb` file has it, it must match the file's locale (case and `_`/`-` are ignored). Fix or remove it and push again. |
| `No translify.json here` | 1 | Run `translify init` in the repository root. |
| `status` reports drift | 1 | Run `translify pull` (or `push`) to bring the two sides back in line. |

## Releasing the `translify` alias

The unscoped `translify` package lives in `alias/`. Its `bin.js` just imports `@chesterbrains/translify-cli`, which it depends on at `>=0.1.0 <1.0.0`, so it follows every 0.x release of the CLI without a republish. It only needs republishing (with a bumped range) for a 1.x major:

```bash
cd alias && npm publish --access public   # then approve the staged release
```

The alias is not part of the CLI's npm tarball and is ignored by lint, typecheck and tests.
