/**
 * What a phone's notification says, in its reader's language (docs/19, M2): the account's
 * (Settings › Language) or, if it follows the device, the phone app's (`push_devices.locale`).
 *
 * The same sentences as the web's and the desktop's system notifications
 * (apps/web/src/i18n/locales/<language>/notifications.json, `system.*`), copied: the API can't
 * read the web's files (another app, another image), and these are a handful. Plus the two that
 * only the phone has: what a notification says without the message's text
 * (`pushMessageText` off, docs/02).
 */
import type { Language } from '@klang/shared';

export interface PushTexts {
  /** A server's message: its author, the channel and the server. */
  readonly titleInServer: (author: string, channel: string, server: string) => string;
  /** Who, when they're no longer known. */
  readonly someone: string;
  /** A message with only files. */
  readonly file: string;
  readonly someoneMention: string;
  readonly roleMention: string;
  /** A channel the reader can't see, in `<#id>`. */
  readonly channel: string;
  /** Without the text, a message that isn't for you by name. */
  readonly hiddenMessage: string;
  /** Without the text, a mention of you (by name, a role or `@everyone`). */
  readonly mentionedYou: string;
  /** Without the text, a direct message. */
  readonly sentYouMessage: string;
}

export const PUSH_TEXTS: Readonly<Record<Language, PushTexts>> = {
  en: {
    titleInServer: (a, c, s) => `${a} in ${c} · ${s}`,
    someone: 'Someone',
    file: 'Sent a file.',
    someoneMention: '@someone',
    roleMention: '@role',
    channel: '#channel',
    hiddenMessage: 'New message',
    mentionedYou: 'Mentioned you.',
    sentYouMessage: 'Sent you a message.',
  },
  es: {
    titleInServer: (a, c, s) => `${a} en ${c} · ${s}`,
    someone: 'Alguien',
    file: 'Ha enviado un archivo.',
    someoneMention: '@alguien',
    roleMention: '@rol',
    channel: '#canal',
    hiddenMessage: 'Mensaje nuevo',
    mentionedYou: 'Te ha mencionado.',
    sentYouMessage: 'Te ha enviado un mensaje.',
  },
  'pt-BR': {
    titleInServer: (a, c, s) => `${a} em ${c} · ${s}`,
    someone: 'Alguém', // spanish-ok: Portuguese, the reader's language
    file: 'Enviou um arquivo.',
    someoneMention: '@alguém', // spanish-ok: Portuguese, the reader's language
    roleMention: '@cargo',
    channel: '#canal',
    hiddenMessage: 'Nova mensagem',
    mentionedYou: 'Mencionou você.',
    sentYouMessage: 'Enviou uma mensagem para você.',
  },
  fr: {
    titleInServer: (a, c, s) => `${a} dans ${c} · ${s}`,
    someone: 'Quelqu’un',
    file: 'A envoyé un fichier.', // spanish-ok: French, the reader's language
    someoneMention: '@quelqu’un',
    roleMention: '@rôle',
    channel: '#salon',
    hiddenMessage: 'Nouveau message',
    mentionedYou: 'T’a mentionné.', // spanish-ok: French, the reader's language
    sentYouMessage: 'T’a envoyé un message.', // spanish-ok: French, the reader's language
  },
  de: {
    titleInServer: (a, c, s) => `${a} in ${c} · ${s}`,
    someone: 'Jemand',
    file: 'Hat eine Datei gesendet.',
    someoneMention: '@jemand',
    roleMention: '@rolle',
    channel: '#kanal',
    hiddenMessage: 'Neue Nachricht',
    mentionedYou: 'Hat dich erwähnt.',
    sentYouMessage: 'Hat dir eine Nachricht gesendet.',
  },
  it: {
    titleInServer: (a, c, s) => `${a} in ${c} · ${s}`,
    someone: 'Qualcuno',
    file: 'Ha inviato un file.',
    someoneMention: '@qualcuno',
    roleMention: '@ruolo',
    channel: '#canale',
    hiddenMessage: 'Nuovo messaggio',
    mentionedYou: 'Ti ha menzionato.',
    sentYouMessage: 'Ti ha inviato un messaggio.',
  },
  ru: {
    titleInServer: (a, c, s) => `${a} в ${c} · ${s}`,
    someone: 'Кто-то',
    file: 'Отправлен файл.',
    someoneMention: '@пользователь',
    roleMention: '@роль',
    channel: '#канал',
    hiddenMessage: 'Новое сообщение',
    mentionedYou: 'Упоминание о вас.',
    sentYouMessage: 'Новое сообщение для вас.',
  },
  ja: {
    titleInServer: (a, c, s) => `${a}（${c} · ${s}）`,
    someone: '誰か',
    file: 'ファイルを送信しました。',
    someoneMention: '@ユーザー',
    roleMention: '@ロール',
    channel: '#チャンネル',
    hiddenMessage: '新しいメッセージ',
    mentionedYou: 'あなたをメンションしました。',
    sentYouMessage: 'メッセージを送信しました。',
  },
  tr: {
    titleInServer: (a, c, s) => `${a} · ${c} · ${s}`,
    someone: 'Biri',
    file: 'Bir dosya gönderdi.',
    someoneMention: '@biri',
    roleMention: '@rol',
    channel: '#kanal',
    hiddenMessage: 'Yeni mesaj',
    mentionedYou: 'Senden bahsetti.',
    sentYouMessage: 'Sana bir mesaj gönderdi.',
  },
  pl: {
    titleInServer: (a, c, s) => `${a} na ${c} · ${s}`,
    someone: 'Ktoś',
    file: 'Wysłano plik.',
    someoneMention: '@ktoś',
    roleMention: '@rola',
    channel: '#kanał',
    hiddenMessage: 'Nowa wiadomość',
    mentionedYou: 'Wspomniano o tobie.',
    sentYouMessage: 'Nowa wiadomość do ciebie.',
  },
};
