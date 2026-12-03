/**
 * The emails the API sends, in the account's language (docs/00, languages): the one they
 * chose, or the one of the request that triggers them if it follows the device (locale.ts).
 *
 * They're few and short, so they live here, one per language, with the type forcing all
 * of them to be there. The tone is the app's (docs/08): what's happening and what to do,
 * no exclamations.
 *
 * Each one goes out as **text and HTML** with the same content. The HTML has the app's
 * look (docs/08's dark theme: the brand on top and a card like a panel) and is built to
 * reach any client: tables, inline styles, 480 px at most, a single image (the K, which if
 * blocked leaves the name as text), the link as a button and also written below in case
 * the button isn't rendered. Transactional: no `List-Unsubscribe` nor any tracking.
 */
import type { Language } from '@klang/shared';

export type EmailKind = 'verify-email' | 'reset-password';

interface Template {
  readonly subject: string;
  /** What goes before the link. */
  readonly before: string;
  /** The button's text (only in the HTML). */
  readonly button: string;
  /** What goes after: what happens if it wasn't you. */
  readonly after: string;
}

const TEMPLATES: Record<EmailKind, Record<Language, Template>> = {
  'verify-email': {
    es: {
      subject: 'Confirma tu correo en Klang',
      before: 'Abre este enlace para confirmar que este correo es tuyo:',
      button: 'Confirmar el correo',
      after: 'Si no has sido tú, no hagas nada: sin abrirlo, no cambia nada.',
    },
    en: {
      subject: 'Confirm your email for Klang',
      before: 'Open this link to confirm this email address is yours:',
      button: 'Confirm email',
      after: 'If this wasn’t you, ignore this email. Nothing changes unless you open the link.',
    },
    'pt-BR': {
      subject: 'Confirme seu e-mail no Klang',
      before: 'Abra este link para confirmar que este e-mail é seu:',
      button: 'Confirmar e-mail',
      after: 'Se não foi você, ignore esta mensagem. Nada muda se você não abrir o link.',
    },
    fr: {
      subject: 'Confirmez votre adresse e-mail sur Klang',
      before: 'Ouvrez ce lien pour confirmer que cette adresse est bien la vôtre :',
      button: 'Confirmer l’adresse',
      after:
        'Si ce n’est pas vous, ignorez ce message : rien ne change tant que le lien n’est pas ouvert.',
    },
    de: {
      subject: 'Bestätige deine E-Mail-Adresse für Klang',
      before: 'Öffne diesen Link, um zu bestätigen, dass diese E-Mail-Adresse dir gehört:',
      button: 'E-Mail-Adresse bestätigen',
      after: 'Warst du das nicht? Dann ignoriere diese E-Mail. Ohne den Link ändert sich nichts.',
    },
    it: {
      subject: 'Conferma la tua email su Klang',
      before: 'Apri questo link per confermare che questo indirizzo è tuo:',
      button: 'Conferma l’email',
      after: 'Se non sei stato tu, ignora questa email: finché non apri il link non cambia nulla.',
    },
    ru: {
      subject: 'Подтвердите почту в Klang',
      before: 'Откройте эту ссылку, чтобы подтвердить, что это ваш адрес:',
      button: 'Подтвердить почту',
      after:
        'Если это были не вы, просто проигнорируйте письмо: пока ссылка не открыта, ничего не изменится.',
    },
    ja: {
      subject: 'Klangのメールアドレスを確認してください',
      before:
        'このメールアドレスがあなたのものであることを確認するには、次のリンクを開いてください。',
      button: 'メールアドレスを確認',
      after:
        '心当たりがない場合は、このメールを無視してください。リンクを開かない限り、何も変わりません。',
    },
    tr: {
      subject: 'Klang için e-posta adresini doğrula',
      before: 'Bu e-posta adresinin sana ait olduğunu doğrulamak için bağlantıyı aç:',
      button: 'E-postayı doğrula',
      after:
        'Bu isteği sen yapmadıysan bu e-postayı yok say. Bağlantıyı açmadığın sürece hiçbir şey değişmez.',
    },
    pl: {
      subject: 'Potwierdź swój e-mail w Klang',
      before: 'Otwórz ten link, aby potwierdzić, że ten adres należy do Ciebie:',
      button: 'Potwierdź e-mail',
      after:
        'Jeśli to nie Ty, zignoruj tę wiadomość. Dopóki nie otworzysz linku, nic się nie zmieni.',
    },
  },
  'reset-password': {
    es: {
      subject: 'Cambia tu contraseña de Klang',
      before:
        'Se ha pedido cambiar la contraseña de tu cuenta. Abre este enlace para poner una nueva:',
      button: 'Poner una contraseña nueva',
      after: 'Si no lo has pedido tú, no hagas nada: tu contraseña sigue siendo la misma.',
    },
    en: {
      subject: 'Reset your Klang password',
      before:
        'Someone asked to reset the password for your account. Open this link to choose a new one:',
      button: 'Choose a new password',
      after: 'If you didn’t ask for this, ignore this email. Your password stays the same.',
    },
    'pt-BR': {
      subject: 'Redefina sua senha do Klang',
      before: 'Foi pedida a redefinição da senha da sua conta. Abra este link para criar uma nova:',
      button: 'Criar uma nova senha',
      after: 'Se não foi você, ignore esta mensagem. Sua senha continua a mesma.',
    },
    fr: {
      subject: 'Réinitialisez votre mot de passe Klang',
      before:
        'Une réinitialisation du mot de passe de votre compte a été demandée. Ouvrez ce lien pour en choisir un nouveau :',
      button: 'Choisir un nouveau mot de passe',
      after:
        'Si vous n’êtes pas à l’origine de cette demande, ignorez ce message : votre mot de passe reste le même.',
    },
    de: {
      subject: 'Setze dein Klang-Passwort zurück',
      before:
        'Für dein Konto wurde ein neues Passwort angefordert. Öffne diesen Link, um eins festzulegen:',
      button: 'Neues Passwort festlegen',
      after: 'Warst du das nicht? Dann ignoriere diese E-Mail. Dein Passwort bleibt unverändert.',
    },
    it: {
      subject: 'Reimposta la tua password di Klang',
      before:
        'È stato chiesto di reimpostare la password del tuo account. Apri questo link per sceglierne una nuova:',
      button: 'Scegli una nuova password',
      after: 'Se non sei stato tu, ignora questa email: la tua password resta la stessa.',
    },
    ru: {
      subject: 'Сброс пароля Klang',
      before: 'Для вашего аккаунта запрошен сброс пароля. Откройте эту ссылку, чтобы задать новый:',
      button: 'Задать новый пароль',
      after: 'Если это были не вы, проигнорируйте письмо: пароль останется прежним.',
    },
    ja: {
      subject: 'Klangのパスワードを再設定してください',
      before:
        'アカウントのパスワード再設定がリクエストされました。新しいパスワードを設定するには、次のリンクを開いてください。',
      button: '新しいパスワードを設定',
      after: '心当たりがない場合は、このメールを無視してください。パスワードは変わりません。',
    },
    tr: {
      subject: 'Klang şifreni sıfırla',
      before:
        'Hesabının şifresini sıfırlama isteği alındı. Yeni bir şifre belirlemek için bağlantıyı aç:',
      button: 'Yeni şifre belirle',
      after: 'Bu isteği sen yapmadıysan bu e-postayı yok say. Şifren aynı kalır.',
    },
    pl: {
      subject: 'Zresetuj hasło do Klang',
      before:
        'Poproszono o zresetowanie hasła do Twojego konta. Otwórz ten link, aby ustawić nowe:',
      button: 'Ustaw nowe hasło',
      after: 'Jeśli to nie Ty, zignoruj tę wiadomość. Twoje hasło pozostanie bez zmian.',
    },
  },
};

/** Below the button, with the link written out: some clients don't render buttons. */
const IF_BUTTON_FAILS: Record<Language, string> = {
  es: 'Si el botón no funciona, copia este enlace en el navegador:',
  en: 'If the button doesn’t work, paste this link into your browser:',
  'pt-BR': 'Se o botão não funcionar, cole este link no navegador:',
  fr: 'Si le bouton ne fonctionne pas, collez ce lien dans votre navigateur :',
  de: 'Falls der Button nicht funktioniert, kopiere diesen Link in deinen Browser:',
  it: 'Se il pulsante non funziona, incolla questo link nel browser:',
  ru: 'Если кнопка не работает, вставьте эту ссылку в браузер:',
  ja: 'ボタンが使えない場合は、このリンクをブラウザに貼り付けてください。',
  tr: 'Düğme çalışmazsa bu bağlantıyı tarayıcına yapıştır:',
  pl: 'Jeśli przycisk nie działa, wklej ten link do przeglądarki:',
};

export interface Email {
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

// The colors of docs/08's dark theme, which is Klang's face: the frame's background, the
// card on the panel with its thread of light, and the button in the accent. All in solid
// hex, no `rgb()` with transparency, since some clients don't understand it.
const FRAME = '#0B0B0E';
const PANEL = '#131317';
const THREAD = '#232329';
const INK = '#ECECF1';
const SECONDARY = '#A3A3AD';
const FAINT = '#8A8A95';
const ACCENT = '#6D4AFF';
const ACCENT_TEXT = '#A99BFF';
const FONT =
  "Geist,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif";

/**
 * The "K" as PNG, served from the landing (apps/landing/public/email): Gmail and Outlook
 * don't render SVG. Next to it goes "Klang" as text, so with images blocked the brand can
 * still be read. The emails sent up to 0.0.21 point at `/correo/logo-k.png`, which the landing
 * keeps serving for good.
 */
export const EMAIL_LOGO = 'https://klang.gg/email/logo-k.png';

/** Where the logo and the footer's link point: Klang Cloud's, or a self-hosted install's. */
export interface EmailBrand {
  readonly logoUrl: string;
  readonly homeUrl: string;
  readonly homeLabel: string;
}

export const CLOUD_BRAND: EmailBrand = {
  logoUrl: EMAIL_LOGO,
  homeUrl: 'https://klang.gg',
  homeLabel: 'klang.gg',
};

/**
 * A self-hosted install (0.0.30, docs/14) sends its own address and loads the logo from its own
 * web (`apps/web/public/email/logo-k.png`): an email it sends never asks klang.gg for anything.
 */
export function selfBrand(webOrigin: string): EmailBrand {
  const home = new URL(webOrigin);
  return {
    logoUrl: new URL('/email/logo-k.png', home).toString(),
    homeUrl: home.origin,
    homeLabel: home.host,
  };
}

function composeHtml(template: Template, locale: Language, url: string, brand: EmailBrand): string {
  const link = escapeHtml(url);
  const p = (text: string, color: string, size: number, margin = 16) =>
    `<p style="margin:0 0 ${String(margin)}px;font-size:${String(size)}px;line-height:1.55;color:${color};">${escapeHtml(text)}</p>`;
  return [
    '<!doctype html>',
    `<html lang="${locale}"><head><meta charset="utf-8">`,
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    // Always dark, like the app: that way clients with dark mode don't flip it.
    '<meta name="color-scheme" content="dark">',
    '<meta name="supported-color-schemes" content="dark">',
    `<title>${escapeHtml(template.subject)}</title></head>`,
    `<body style="margin:0;padding:0;background:${FRAME};">`,
    // The line the inbox shows below the subject, and nothing else.
    `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:${FRAME};">${escapeHtml(template.before)}</div>`,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${FRAME};font-family:${FONT};">`,
    '<tr><td align="center" style="padding:40px 16px;">',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;">',
    // The brand, like in the app's bar: the K and the name.
    '<tr><td style="padding:0 4px 20px;">',
    '<table role="presentation" cellpadding="0" cellspacing="0"><tr>',
    `<td style="padding-right:10px;vertical-align:middle;"><img src="${escapeHtml(brand.logoUrl)}" width="28" height="28" alt="" style="display:block;border:0;"></td>`,
    `<td style="vertical-align:middle;font-size:18px;font-weight:600;letter-spacing:-0.01em;color:${INK};">Klang</td>`,
    '</tr></table>',
    '</td></tr>',
    // The card, like an app panel over the frame.
    `<tr><td style="background:${PANEL};border:1px solid ${THREAD};border-radius:14px;padding:32px;">`,
    `<h1 style="margin:0 0 12px;font-size:20px;line-height:1.3;font-weight:600;letter-spacing:-0.01em;color:${INK};">${escapeHtml(template.subject)}</h1>`,
    p(template.before, SECONDARY, 15, 24),
    '<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 24px;"><tr>',
    `<td style="border-radius:8px;background:${ACCENT};">`,
    `<a href="${link}" style="display:inline-block;padding:12px 20px;font-size:15px;font-weight:600;color:#FFFFFF;text-decoration:none;border-radius:8px;">${escapeHtml(template.button)}</a>`,
    '</td></tr></table>',
    p(template.after, FAINT, 14, 24),
    `<div style="border-top:1px solid ${THREAD};margin:0 0 16px;line-height:0;font-size:0;">&nbsp;</div>`,
    p(IF_BUTTON_FAILS[locale], FAINT, 12, 8),
    `<p style="margin:0;font-size:12px;line-height:1.5;word-break:break-all;"><a href="${link}" style="color:${ACCENT_TEXT};text-decoration:underline;">${link}</a></p>`,
    '</td></tr>',
    `<tr><td style="padding:20px 4px 0;font-size:12px;line-height:1.5;color:${FAINT};">Klang · <a href="${escapeHtml(brand.homeUrl)}" style="color:${FAINT};text-decoration:underline;">${escapeHtml(brand.homeLabel)}</a></td></tr>`,
    '</table>',
    '</td></tr></table></body></html>',
  ].join('');
}

export function composeEmail(
  type: EmailKind,
  locale: Language,
  url: string,
  brand: EmailBrand = CLOUD_BRAND,
): Email {
  const template = TEMPLATES[type][locale];
  return {
    subject: template.subject,
    text: `${template.before}\n\n${url}\n\n${template.after}\n\n--\nKlang · ${brand.homeUrl}`,
    html: composeHtml(template, locale, url, brand),
  };
}
