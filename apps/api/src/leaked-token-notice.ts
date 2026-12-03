/**
 * What the owner of a leaked bot token reads in the bell, in their language (Klang 0.0.26, U10;
 * secret-scanning.ts; docs/02, `notifications`). Its own file, like the emails: the texts in the
 * ten languages are allowed here by path (scripts/check-spanish.mjs).
 */
import type { Language } from '@klang/shared';

type NoticeText = (application: string, where: string) => string;

/**
 * The bell's text, in the owner's language. It goes in `reason`, which every client shows
 * under "Notice from the team"; the 0.0.26 web paints `leakedToken` with its own texts.
 */
const LEAK_NOTICE: Record<Language, NoticeText> = {
  es: (app, where) =>
    `El token de «${app}» apareció en público (${where}) y lo hemos revocado. Restablécelo en el portal de desarrolladores para que tu bot vuelva a conectarse.`,
  en: (app, where) =>
    `The token of “${app}” was found in public (${where}) and we revoked it. Reset it in the developer portal so your bot can connect again.`,
  'pt-BR': (app, where) =>
    `O token de “${app}” foi encontrado em público (${where}) e nós o revogamos. Redefina-o no portal de desenvolvedores para que seu bot volte a se conectar.`,
  fr: (app, where) =>
    `Le token de « ${app} » a été trouvé en public (${where}) et nous l’avons révoqué. Réinitialisez-le dans le portail des développeurs pour que votre bot puisse se reconnecter.`,
  de: (app, where) =>
    `Der Token von „${app}“ wurde öffentlich gefunden (${where}), deshalb haben wir ihn widerrufen. Setze ihn im Entwicklerportal zurück, damit sich dein Bot wieder verbinden kann.`,
  it: (app, where) =>
    `Il token di «${app}» è stato trovato in pubblico (${where}) e lo abbiamo revocato. Reimpostalo nel portale per sviluppatori perché il tuo bot possa riconnettersi.`,
  ru: (app, where) =>
    `Токен «${app}» оказался в открытом доступе (${where}), и мы его отозвали. Сбросьте его на портале разработчиков, чтобы бот снова смог подключиться.`,
  ja: (app, where) =>
    `「${app}」のトークンが公開された場所（${where}）で見つかったため、無効にしました。ボットを再び接続するには、開発者ポータルでトークンをリセットしてください。`,
  tr: (app, where) =>
    `“${app}” uygulamasının token’ı herkese açık bir yerde bulundu (${where}) ve iptal edildi. Botunun yeniden bağlanabilmesi için token’ı geliştirici portalında sıfırla.`,
  pl: (app, where) =>
    `Token aplikacji „${app}” został znaleziony publicznie (${where}), więc go unieważniliśmy. Zresetuj go w portalu deweloperskim, aby bot mógł znów się połączyć.`,
};

/** The text of the bell for an owner, in their language (`GitHub` if there's no URL). */
export function leakNotice(language: Language, application: string, url: string | null): string {
  return LEAK_NOTICE[language](application, url ?? 'GitHub');
}
