/**
 * The notice of a staff decision (docs/18, what the person sees): composed here, by the API,
 * in the person's language (`users.locale`, or English), stored as it was given
 * (`platform_sanctions.notice`) and painted by the apps as it is, as escaped text. Like
 * emails.ts: one object per language, and the type forces all ten to be there.
 *
 * What's left out depends on the treatment (docs/18, the sections and what's left out):
 * protected cases give fewer facts (no channel nor conversation name, only the month),
 * restricted ones neither facts nor the team's note, and a generic rule. Never in a notice:
 * who reported, what was removed (the text or the image), the internal note nor who decided.
 *
 * Dates go in UTC with the zone said: the API doesn't know the person's time zone, and a time
 * without one would read as theirs.
 */
import {
  LANGUAGES,
  isLanguage,
  reasonEntry,
  type DecisionFacts,
  type DecisionNoticeContent,
  type DecisionPlace,
  type DecisionSource,
  type DecisionTreatment,
  type DecisionType,
  type FeatureLimitKind,
  type Language,
  type NoticeSectionKey,
  type ReasonCode,
  type RuleAnchor,
} from '@klang/shared';

type Counted = (count: number) => string;
type Named = (server: string) => string;
type Dated = (date: string) => string;

interface Templates {
  readonly title: {
    readonly warning: string;
    readonly messages: Counted;
    /** An incoming webhook's messages (0.0.23): to whoever created it, or the server's owner. */
    readonly webhook_message: (count: number, webhook: string) => string;
    readonly avatar: string;
    readonly banner: string;
    readonly bio: string;
    readonly display_name: string;
    /** Klang 0.0.28: the pronouns and the links (P2, P5). */
    readonly pronouns: string;
    readonly links: string;
    /** Klang 0.0.28 (P3): the avatar, banner or bio of their profile in one server. */
    readonly server_avatar: Named;
    readonly server_banner: Named;
    readonly server_bio: Named;
    readonly guild_icon: Named;
    readonly guild_banner: Named;
    readonly discovery_listing: Named;
    readonly feature_limit: string;
    readonly suspension: string;
    readonly ban: string;
    readonly guild_suspension: Named;
    /** A bot's application (0.0.25): to its owner, with its name. */
    readonly application_suspension: (application: string) => string;
  };
  readonly effects: {
    readonly warning: string;
    readonly content_removal: string;
    readonly display_name: string;
    readonly discovery_listing: string;
    readonly limitHead: Dated;
    readonly limits: Readonly<Record<FeatureLimitKind, string>>;
    readonly limitFoot: string;
    readonly suspension: Dated;
    readonly ban: string;
    readonly guild_suspension: string;
    readonly application_suspension: string;
  };
  /** The titles of the rules (docs/18): the notice says the rule's, not the code's. */
  readonly rules: Readonly<Record<RuleAnchor, string>>;
  /** "Why: {rule}. It's one of our rules:" (the link goes after, on its own). */
  readonly rule: (rule: string) => string;
  readonly ruleRestricted: string;
  readonly where: {
    /** `#a` or `#a and #b`, in a server. */
    readonly inServer: (channels: string, server: string) => string;
    readonly dm: string;
    readonly group: string;
    /** The last item of the list beyond two places: "4 more places". */
    readonly more: (count: number) => string;
  };
  readonly facts: {
    readonly one: (where: string, date: string) => string;
    readonly many: (count: number, where: string, from: string, to: string) => string;
    readonly reduced: (count: number, place: string, month: string) => string;
    readonly piece: Dated;
    readonly basedOn: (count: number, where: string, from: string, to: string) => string;
    readonly webhookOne: (webhook: string, where: string, date: string) => string;
    readonly webhookMany: (
      count: number,
      webhook: string,
      where: string,
      from: string,
      to: string,
    ) => string;
  };
  readonly process: Readonly<Record<DecisionSource, string>> & { readonly automated: string };
  readonly appeal: string;
  readonly appealed: string;
  readonly redress: string;
  readonly reference: (id: string, date: string) => string;
  readonly lifted: Dated;
  readonly liftedRemoval: string;
}

/** Plural forms by the language's rules (`Intl.PluralRules`). */
function plural(
  locale: Language,
  count: number,
  forms: Partial<Record<Intl.LDMLPluralRule, string>> & { readonly other: string },
): string {
  const form = forms[new Intl.PluralRules(locale).select(count)] ?? forms.other;
  return form.replace('#', String(count));
}

const T: Record<Language, Templates> = {
  en: {
    title: {
      warning: 'A warning from the Klang team',
      messages: (n) =>
        n === 1
          ? 'We’ve removed one of your messages'
          : `We’ve removed ${String(n)} of your messages`,
      webhook_message: (n, w) =>
        n === 1
          ? `We’ve removed a message from the webhook ${w}`
          : `We’ve removed ${String(n)} messages from the webhook ${w}`,
      avatar: 'We’ve removed your avatar',
      banner: 'We’ve removed your banner',
      bio: 'We’ve removed your bio',
      display_name: 'We’ve removed your display name',
      pronouns: 'We’ve removed your pronouns',
      links: 'We’ve removed the links from your profile',
      server_avatar: (s) => `We’ve removed your avatar in ${s}`,
      server_banner: (s) => `We’ve removed your banner in ${s}`,
      server_bio: (s) => `We’ve removed your bio in ${s}`,
      guild_icon: (s) => `We’ve removed ${s}’s icon`,
      guild_banner: (s) => `We’ve removed ${s}’s banner`,
      discovery_listing: (s) => `We’ve removed ${s} from Discovery`,
      feature_limit: 'We’ve limited some features of your account',
      suspension: 'Your account is suspended',
      ban: 'Your account has been closed',
      guild_suspension: (s) => `We’ve suspended ${s}`,
      application_suspension: (a) => `We’ve suspended your application ${a}`,
    },
    effects: {
      warning:
        'Nothing changes on your account, but the warning stays on it. If it happens again, the next decision may be more serious.',
      content_removal: 'No one can see it any more. Your account works as usual.',
      display_name: 'Your username shows instead. Your account works as usual.',
      discovery_listing:
        'It no longer shows in Discovery. Its members and invites stay as they are.',
      limitHead: (d) => `Until ${d}:`,
      limits: {
        direct_messages: 'you can’t open direct messages, or write or call in them or in groups.',
        friend_requests: 'you can’t send friend requests.',
        reports: 'you can’t report. You can still appeal this decision.',
        purchases:
          'you can’t buy plans, tiers or the Overture Pass. What you already have stays, and you can cancel it.',
      },
      limitFoot: 'Everything else works as usual.',
      suspension: (d) =>
        `Until ${d} you can’t use Klang, only see this decision and appeal it. You can’t create another account either.`,
      ban: 'You can’t use Klang again, with this account or another one.',
      guild_suspension:
        'No one can see it or join it until we lift this. Your account works as usual.',
      application_suspension:
        'Its bot stopped working right away: its token no longer works, and it stays in its servers without doing anything until we lift this. Your account works as usual.',
    },
    rules: {
      'rules-child-safety': 'Child safety',
      'rules-illegal': 'Illegal content or activity',
      'rules-harassment': 'Harassment, threats, hate or violence',
      'rules-privacy': 'Someone else’s personal data or intimate images',
      'rules-self-harm': 'Promoting self-harm or suicide',
      'rules-spam': 'Spam, scams, impersonation and malware',
      'rules-recording': 'Recording people without their knowledge',
      'rules-ip': 'Copyright, trademarks and other rights',
      'rules-platform': 'Attacking the service or getting around its limits',
      'account-names': 'Names that impersonate or offend',
      edad: 'Minimum age',
      'rules-report-abuse': 'Abusing reports',
      'rules-sanction-evasion': 'Getting around a team decision',
      'rules-sexual-content': 'Explicit sexual content in public places',
      'rules-graphic-violence': 'Graphic violence',
    },
    rule: (r) => `Why: ${r}. It’s one of our rules:`,
    ruleRestricted: 'Why: breaking Klang’s terms of service:',
    where: {
      inServer: (c, s) => `${c} in ${s}`,
      dm: 'a direct message',
      group: 'a group',
      more: (n) => `${String(n)} more ${n === 1 ? 'place' : 'places'}`,
    },
    facts: {
      one: (w, d) => `The message you wrote in ${w} on ${d}.`,
      many: (n, w, f, t) => `${String(n)} messages in ${w}, between ${f} and ${t}.`,
      reduced: (n, p, m) =>
        `${n === 1 ? 'One message' : `${String(n)} messages`} in ${p}, in ${m}.`,
      webhookOne: (h, w, d) => `The message the webhook ${h} posted in ${w} on ${d}.`,
      webhookMany: (n, h, w, f, t) =>
        `${String(n)} messages the webhook ${h} posted in ${w}, between ${f} and ${t}.`,
      piece: (d) => `As it looked on ${d}.`,
      basedOn: (n, w, f, t) =>
        n === 1
          ? `Because of one message in ${w}, on ${f}.`
          : `Because of ${String(n)} messages in ${w}, between ${f} and ${t}.`,
    },
    process: {
      report: 'A person on the Klang team decided this after reviewing a report.',
      staff_review: 'A person on the Klang team decided this during their own review.',
      appeal: 'A person on the Klang team decided this when reviewing your appeal.',
      automated: 'An automated system spotted it first; a person made the decision.',
    },
    appeal:
      'If you think we got it wrong, you can appeal once, from here. The team will review it and let you know the outcome.',
    appealed: 'You’ve already appealed this decision. We’ll let you know the outcome.',
    redress:
      'You can also go to an out-of-court dispute settlement body certified under the Digital Services Act, or to the courts.',
    reference: (id, d) => `Decision ${id} · ${d}`,
    lifted: (d) => `We lifted this decision on ${d}.`,
    liftedRemoval: 'We can’t bring back what was removed, but you can post it again.',
  },
  es: {
    title: {
      warning: 'Un aviso del equipo de Klang',
      messages: (n) =>
        n === 1 ? 'Hemos quitado un mensaje tuyo' : `Hemos quitado ${String(n)} mensajes tuyos`,
      webhook_message: (n, w) =>
        n === 1
          ? `Hemos quitado un mensaje del webhook ${w}`
          : `Hemos quitado ${String(n)} mensajes del webhook ${w}`,
      avatar: 'Hemos quitado tu avatar',
      banner: 'Hemos quitado tu banner',
      bio: 'Hemos quitado tu biografía',
      display_name: 'Hemos quitado tu nombre para mostrar',
      pronouns: 'Hemos quitado tus pronombres',
      links: 'Hemos quitado los enlaces de tu perfil',
      server_avatar: (s) => `Hemos quitado tu avatar en ${s}`,
      server_banner: (s) => `Hemos quitado tu banner en ${s}`,
      server_bio: (s) => `Hemos quitado tu biografía en ${s}`,
      guild_icon: (s) => `Hemos quitado el icono de ${s}`,
      guild_banner: (s) => `Hemos quitado el banner de ${s}`,
      discovery_listing: (s) => `Hemos sacado ${s} de Descubrir`,
      feature_limit: 'Hemos limitado algunas funciones de tu cuenta',
      suspension: 'Tu cuenta está suspendida',
      ban: 'Tu cuenta está cerrada',
      guild_suspension: (s) => `Hemos suspendido ${s}`,
      application_suspension: (a) => `Hemos suspendido tu aplicación ${a}`,
    },
    effects: {
      warning:
        'No cambia nada en tu cuenta, pero el aviso queda en ella. Si vuelve a pasar, la próxima decisión puede ser más grave.',
      content_removal: 'Ya no lo ve nadie. Tu cuenta sigue funcionando como siempre.',
      display_name: 'Ahora se ve tu nombre de usuario. Tu cuenta sigue funcionando como siempre.',
      discovery_listing:
        'Ya no sale en Descubrir. Quien está dentro y las invitaciones siguen igual.',
      limitHead: (d) => `Hasta el ${d}:`,
      limits: {
        direct_messages:
          'no puedes abrir mensajes directos ni escribir o llamar en ellos ni en los grupos.',
        friend_requests: 'no puedes mandar solicitudes de amistad.',
        reports: 'no puedes reportar. Recurrir esta decisión, sí.',
        purchases:
          'no puedes comprar planes, tiers ni el Overture Pass. Lo que ya tienes sigue, y puedes cancelarlo.',
      },
      limitFoot: 'Todo lo demás funciona como siempre.',
      suspension: (d) =>
        `Hasta el ${d} no puedes usar Klang: solo ver esta decisión y recurrirla. Tampoco puedes crear otra cuenta.`,
      ban: 'No puedes volver a usar Klang, ni con esta cuenta ni con otra.',
      guild_suspension:
        'Nadie lo ve ni puede entrar hasta que lo levantemos. Tu cuenta sigue funcionando como siempre.',
      application_suspension:
        'Su bot ha dejado de funcionar al momento: su token ya no vale, y se queda en sus servidores sin hacer nada hasta que lo levantemos. Tu cuenta sigue funcionando como siempre.',
    },
    rules: {
      'rules-child-safety': 'La seguridad de los menores',
      'rules-illegal': 'Contenido o actividad ilegal',
      'rules-harassment': 'Acoso, amenazas, odio o violencia',
      'rules-privacy': 'Datos personales o imágenes íntimas de otra persona',
      'rules-self-harm': 'Promover las autolesiones o el suicidio',
      'rules-spam': 'Spam, estafas, suplantaciones y programas maliciosos',
      'rules-recording': 'Grabar a otras personas sin que lo sepan',
      'rules-ip': 'Derechos de autor, marcas y otros derechos',
      'rules-platform': 'Atacar el servicio o saltarse sus límites',
      'account-names': 'Nombres que suplantan u ofenden',
      edad: 'Edad mínima',
      'rules-report-abuse': 'Abusar de los reportes',
      'rules-sanction-evasion': 'Saltarse una decisión del equipo',
      'rules-sexual-content': 'Contenido sexual explícito a la vista de todos',
      'rules-graphic-violence': 'Violencia explícita',
    },
    rule: (r) => `Por qué: ${r}. Es una de nuestras normas:`,
    ruleRestricted: 'Por qué: incumplir los términos de servicio de Klang:',
    where: {
      inServer: (c, s) => `${c} de ${s}`,
      dm: 'un mensaje directo',
      group: 'un grupo',
      more: (n) => `${String(n)} ${n === 1 ? 'sitio más' : 'sitios más'}`,
    },
    facts: {
      one: (w, d) => `El mensaje que escribiste en ${w} el ${d}.`,
      many: (n, w, f, t) => `${String(n)} mensajes en ${w}, entre el ${f} y el ${t}.`,
      reduced: (n, p, m) => `${n === 1 ? 'Un mensaje' : `${String(n)} mensajes`} en ${p}, en ${m}.`,
      webhookOne: (h, w, d) => `El mensaje que publicó el webhook ${h} en ${w} el ${d}.`,
      webhookMany: (n, h, w, f, t) =>
        `${String(n)} mensajes que publicó el webhook ${h} en ${w}, entre el ${f} y el ${t}.`,
      piece: (d) => `Tal como se veía el ${d}.`,
      basedOn: (n, w, f, t) =>
        n === 1
          ? `Por un mensaje en ${w}, el ${f}.`
          : `Por ${String(n)} mensajes en ${w}, entre el ${f} y el ${t}.`,
    },
    process: {
      report: 'Lo ha decidido una persona del equipo de Klang después de revisar un reporte.',
      staff_review: 'Lo ha decidido una persona del equipo de Klang en una revisión propia.',
      appeal: 'Lo ha decidido una persona del equipo de Klang al revisar tu recurso.',
      automated: 'Lo detectó primero un sistema automático; la decisión la ha tomado una persona.',
    },
    appeal:
      'Si crees que nos hemos equivocado, puedes recurrir una vez, desde aquí. Lo revisará el equipo y te diremos el resultado.',
    appealed: 'Ya has recurrido esta decisión. Te diremos el resultado.',
    redress:
      'También puedes acudir a un órgano de resolución extrajudicial de litigios certificado conforme al Reglamento de Servicios Digitales, o a los tribunales.',
    reference: (id, d) => `Decisión ${id} · ${d}`,
    lifted: (d) => `Hemos levantado esta decisión el ${d}.`,
    liftedRemoval: 'No podemos devolver lo que se quitó, pero puedes volver a publicarlo.',
  },
  'pt-BR': {
    title: {
      warning: 'Um aviso da equipe do Klang',
      messages: (n) =>
        n === 1 ? 'Removemos uma mensagem sua' : `Removemos ${String(n)} mensagens suas`,
      webhook_message: (n, w) =>
        n === 1
          ? `Removemos uma mensagem do webhook ${w}`
          : `Removemos ${String(n)} mensagens do webhook ${w}`,
      avatar: 'Removemos seu avatar',
      banner: 'Removemos seu banner',
      bio: 'Removemos sua bio',
      display_name: 'Removemos seu nome de exibição',
      pronouns: 'Removemos seus pronomes',
      links: 'Removemos os links do seu perfil',
      server_avatar: (s) => `Removemos seu avatar em ${s}`,
      server_banner: (s) => `Removemos seu banner em ${s}`,
      server_bio: (s) => `Removemos sua bio em ${s}`,
      guild_icon: (s) => `Removemos o ícone de ${s}`,
      guild_banner: (s) => `Removemos o banner de ${s}`,
      discovery_listing: (s) => `Tiramos ${s} do Explorar`,
      feature_limit: 'Limitamos algumas funções da sua conta',
      suspension: 'Sua conta está suspensa',
      ban: 'Sua conta foi encerrada',
      guild_suspension: (s) => `Suspendemos ${s}`,
      application_suspension: (a) => `Suspendemos seu aplicativo ${a}`,
    },
    effects: {
      warning:
        'Nada muda na sua conta, mas o aviso fica registrado nela. Se acontecer de novo, a próxima decisão pode ser mais grave.',
      content_removal: 'Ninguém vê mais. Sua conta continua funcionando normalmente.',
      display_name:
        'Agora aparece o seu nome de usuário. Sua conta continua funcionando normalmente.',
      discovery_listing:
        'Ele não aparece mais no Explorar. Os membros e os convites continuam como estão.',
      limitHead: (d) => `Até ${d}:`,
      limits: {
        direct_messages:
          'você não pode abrir mensagens diretas, nem escrever ou ligar nelas ou nos grupos.',
        friend_requests: 'você não pode enviar pedidos de amizade.',
        reports: 'você não pode denunciar. Recorrer desta decisão, sim.',
        purchases:
          'você não pode comprar planos, tiers nem o Overture Pass. O que você já tem continua, e você pode cancelar.',
      },
      limitFoot: 'Todo o resto funciona normalmente.',
      suspension: (d) =>
        `Até ${d} você não pode usar o Klang, só ver esta decisão e recorrer dela. Você também não pode criar outra conta.`,
      ban: 'Você não pode voltar a usar o Klang, nem com esta conta nem com outra.',
      guild_suspension:
        'Ninguém consegue vê-lo nem entrar até que a gente retire a suspensão. Sua conta continua funcionando normalmente.',
      application_suspension:
        'O bot dele parou de funcionar na hora: o token não vale mais, e ele fica nos servidores sem fazer nada até que a gente retire a suspensão. Sua conta continua funcionando normalmente.',
    },
    rules: {
      'rules-child-safety': 'A segurança de menores',
      'rules-illegal': 'Conteúdo ou atividade ilegal',
      'rules-harassment': 'Assédio, ameaças, ódio ou violência',
      'rules-privacy': 'Dados pessoais ou imagens íntimas de outra pessoa',
      'rules-self-harm': 'Incentivar a automutilação ou o suicídio',
      'rules-spam': 'Spam, golpes, falsificação de identidade e programas maliciosos',
      'rules-recording': 'Gravar outras pessoas sem que elas saibam',
      'rules-ip': 'Direitos autorais, marcas e outros direitos',
      'rules-platform': 'Atacar o serviço ou burlar os limites dele',
      'account-names': 'Nomes que se passam por outra pessoa ou ofendem',
      edad: 'Idade mínima',
      'rules-report-abuse': 'Abusar das denúncias',
      'rules-sanction-evasion': 'Burlar uma decisão da equipe',
      'rules-sexual-content': 'Conteúdo sexual explícito à vista de todos',
      'rules-graphic-violence': 'Violência explícita',
    },
    rule: (r) => `Por quê: ${r}. É uma das nossas regras:`,
    ruleRestricted: 'Por quê: descumprir os termos de serviço do Klang:',
    where: {
      inServer: (c, s) => `${c} em ${s}`,
      dm: 'uma mensagem direta',
      group: 'um grupo',
      more: (n) => `mais ${String(n)} ${n === 1 ? 'lugar' : 'lugares'}`,
    },
    facts: {
      one: (w, d) => `A mensagem que você escreveu em ${w} em ${d}.`,
      many: (n, w, f, t) => `${String(n)} mensagens em ${w}, entre ${f} e ${t}.`,
      reduced: (n, p, m) =>
        `${n === 1 ? 'Uma mensagem' : `${String(n)} mensagens`} em ${p}, em ${m}.`,
      webhookOne: (h, w, d) => `A mensagem que o webhook ${h} publicou em ${w} em ${d}.`,
      webhookMany: (n, h, w, f, t) =>
        `${String(n)} mensagens que o webhook ${h} publicou em ${w}, entre ${f} e ${t}.`,
      piece: (d) => `Como estava em ${d}.`,
      basedOn: (n, w, f, t) =>
        n === 1
          ? `Por causa de uma mensagem em ${w}, em ${f}.`
          : `Por causa de ${String(n)} mensagens em ${w}, entre ${f} e ${t}.`,
    },
    process: {
      report: 'Uma pessoa da equipe do Klang decidiu isso depois de analisar uma denúncia.',
      staff_review: 'Uma pessoa da equipe do Klang decidiu isso numa análise própria.',
      appeal: 'Uma pessoa da equipe do Klang decidiu isso ao analisar o seu recurso.',
      automated: 'Um sistema automático detectou primeiro; quem decidiu foi uma pessoa.',
    },
    appeal:
      'Se você acha que erramos, pode recorrer uma vez, por aqui. A equipe vai analisar e te avisar do resultado.',
    appealed: 'Você já recorreu desta decisão. Vamos te avisar do resultado.',
    redress:
      'Você também pode recorrer a um órgão de resolução extrajudicial de litígios certificado nos termos do Regulamento dos Serviços Digitais da UE, ou à Justiça.',
    reference: (id, d) => `Decisão ${id} · ${d}`,
    lifted: (d) => `Retiramos esta decisão em ${d}.`,
    liftedRemoval: 'Não conseguimos devolver o que foi removido, mas você pode publicar de novo.',
  },
  fr: {
    title: {
      warning: 'Un avertissement de l’équipe Klang',
      messages: (n) =>
        n === 1
          ? 'Nous avons retiré l’un de vos messages'
          : `Nous avons retiré ${String(n)} de vos messages`,
      webhook_message: (n, w) =>
        n === 1
          ? `Nous avons retiré un message du webhook ${w}`
          : `Nous avons retiré ${String(n)} messages du webhook ${w}`,
      avatar: 'Nous avons retiré votre avatar',
      banner: 'Nous avons retiré votre bannière',
      bio: 'Nous avons retiré votre bio',
      display_name: 'Nous avons retiré votre nom d’affichage',
      pronouns: 'Nous avons retiré vos pronoms',
      links: 'Nous avons retiré les liens de votre profil',
      server_avatar: (s) => `Nous avons retiré votre avatar sur ${s}`,
      server_banner: (s) => `Nous avons retiré votre bannière sur ${s}`,
      server_bio: (s) => `Nous avons retiré votre bio sur ${s}`,
      guild_icon: (s) => `Nous avons retiré l’icône de ${s}`,
      guild_banner: (s) => `Nous avons retiré la bannière de ${s}`,
      discovery_listing: (s) => `Nous avons retiré ${s} de Découvrir`,
      feature_limit: 'Nous avons limité certaines fonctionnalités de votre compte',
      suspension: 'Votre compte est suspendu',
      ban: 'Votre compte a été fermé',
      guild_suspension: (s) => `Nous avons suspendu ${s}`,
      application_suspension: (a) => `Nous avons suspendu votre application ${a}`,
    },
    effects: {
      warning:
        'Rien ne change sur votre compte, mais l’avertissement y reste inscrit. Si cela se reproduit, la prochaine décision pourra être plus sévère.',
      content_removal: 'Personne ne peut plus le voir. Votre compte fonctionne normalement.',
      display_name:
        'C’est désormais votre nom d’utilisateur qui s’affiche. Votre compte fonctionne normalement.',
      discovery_listing:
        'Il n’apparaît plus dans Découvrir. Ses membres et ses invitations restent inchangés.',
      limitHead: (d) => `Jusqu’au ${d} :`,
      limits: {
        direct_messages:
          'vous ne pouvez pas ouvrir de messages privés, ni écrire ou appeler dans ceux-ci ou dans les groupes.',
        friend_requests: 'vous ne pouvez pas envoyer de demandes d’ami.',
        reports:
          'vous ne pouvez pas faire de signalements. Vous pouvez toujours faire appel de cette décision.',
        purchases:
          'vous ne pouvez pas acheter de forfaits, de tiers ni l’Overture Pass. Ce que vous avez déjà reste, et vous pouvez l’annuler.',
      },
      limitFoot: 'Tout le reste fonctionne normalement.',
      suspension: (d) =>
        `Jusqu’au ${d}, vous ne pouvez pas utiliser Klang, seulement consulter cette décision et faire appel. Vous ne pouvez pas non plus créer d’autre compte.`,
      ban: 'Vous ne pouvez plus utiliser Klang, ni avec ce compte ni avec un autre.',
      guild_suspension:
        'Personne ne peut le voir ni le rejoindre tant que nous n’aurons pas levé cette mesure. Votre compte fonctionne normalement.',
      application_suspension:
        'Son bot a cessé de fonctionner immédiatement : son token ne marche plus, et il reste sur ses serveurs sans rien faire tant que nous n’aurons pas levé cette mesure. Votre compte fonctionne normalement.',
    },
    rules: {
      'rules-child-safety': 'La sécurité des mineurs',
      'rules-illegal': 'Contenu ou activité illégale',
      'rules-harassment': 'Harcèlement, menaces, haine ou violence',
      'rules-privacy': 'Les données personnelles ou les images intimes d’une autre personne',
      'rules-self-harm': 'Promouvoir l’automutilation ou le suicide',
      'rules-spam': 'Spam, arnaques, usurpations d’identité et logiciels malveillants',
      'rules-recording': 'Enregistrer des personnes à leur insu',
      'rules-ip': 'Droits d’auteur, marques et autres droits',
      'rules-platform': 'Attaquer le service ou contourner ses limites',
      'account-names': 'Les noms qui usurpent une identité ou qui offensent',
      edad: 'L’âge minimum',
      'rules-report-abuse': 'Abuser des signalements',
      'rules-sanction-evasion': 'Contourner une décision de l’équipe',
      'rules-sexual-content': 'Contenu sexuel explicite à la vue de tous',
      'rules-graphic-violence': 'Violence explicite',
    },
    rule: (r) => `Pourquoi : ${r}. C’est l’une de nos règles :`,
    ruleRestricted: 'Pourquoi : non-respect des conditions d’utilisation de Klang :',
    where: {
      inServer: (c, s) => `${c} sur ${s}`,
      dm: 'un message privé',
      group: 'un groupe',
      more: (n) => `${String(n)} ${n === 1 ? 'autre endroit' : 'autres endroits'}`,
    },
    facts: {
      one: (w, d) => `Le message que vous avez écrit dans ${w} le ${d}.`,
      many: (n, w, f, t) => `${String(n)} messages dans ${w}, entre le ${f} et le ${t}.`,
      reduced: (n, p, m) =>
        `${n === 1 ? 'Un message' : `${String(n)} messages`} dans ${p}, en ${m}.`,
      webhookOne: (h, w, d) => `Le message publié par le webhook ${h} dans ${w} le ${d}.`,
      webhookMany: (n, h, w, f, t) =>
        `${String(n)} messages publiés par le webhook ${h} dans ${w}, entre le ${f} et le ${t}.`,
      piece: (d) => `Tel qu’il apparaissait le ${d}.`,
      basedOn: (n, w, f, t) =>
        n === 1
          ? `En raison d’un message dans ${w}, le ${f}.`
          : `En raison de ${String(n)} messages dans ${w}, entre le ${f} et le ${t}.`,
    },
    process: {
      report:
        'Une personne de l’équipe Klang a pris cette décision après avoir examiné un signalement.',
      staff_review:
        'Une personne de l’équipe Klang a pris cette décision lors de son propre examen.',
      appeal: 'Une personne de l’équipe Klang a pris cette décision en examinant votre appel.',
      automated: 'Un système automatique l’a repéré en premier ; c’est une personne qui a décidé.',
    },
    appeal:
      'Si vous pensez que nous nous sommes trompés, vous pouvez faire appel une fois, depuis cette page. L’équipe l’examinera et vous informera du résultat.',
    appealed: 'Vous avez déjà fait appel de cette décision. Nous vous informerons du résultat.',
    redress:
      'Vous pouvez aussi vous adresser à un organisme de règlement extrajudiciaire des litiges certifié au titre du règlement sur les services numériques, ou aux tribunaux.',
    reference: (id, d) => `Décision ${id} · ${d}`,
    lifted: (d) => `Nous avons levé cette décision le ${d}.`,
    liftedRemoval:
      'Nous ne pouvons pas restaurer ce qui a été retiré, mais vous pouvez le publier à nouveau.',
  },
  de: {
    title: {
      warning: 'Eine Verwarnung des Klang-Teams',
      messages: (n) =>
        n === 1
          ? 'Wir haben eine deiner Nachrichten entfernt'
          : `Wir haben ${String(n)} deiner Nachrichten entfernt`,
      webhook_message: (n, w) =>
        n === 1
          ? `Wir haben eine Nachricht des Webhooks ${w} entfernt`
          : `Wir haben ${String(n)} Nachrichten des Webhooks ${w} entfernt`,
      avatar: 'Wir haben deinen Avatar entfernt',
      banner: 'Wir haben dein Banner entfernt',
      bio: 'Wir haben deine Bio entfernt',
      display_name: 'Wir haben deinen Anzeigenamen entfernt',
      pronouns: 'Wir haben deine Pronomen entfernt',
      links: 'Wir haben die Links aus deinem Profil entfernt',
      server_avatar: (s) => `Wir haben deinen Avatar auf ${s} entfernt`,
      server_banner: (s) => `Wir haben dein Banner auf ${s} entfernt`,
      server_bio: (s) => `Wir haben deine Bio auf ${s} entfernt`,
      guild_icon: (s) => `Wir haben das Symbol von ${s} entfernt`,
      guild_banner: (s) => `Wir haben das Banner von ${s} entfernt`,
      discovery_listing: (s) => `Wir haben ${s} aus Entdecken entfernt`,
      feature_limit: 'Wir haben einige Funktionen deines Kontos eingeschränkt',
      suspension: 'Dein Konto ist gesperrt',
      ban: 'Dein Konto wurde geschlossen',
      guild_suspension: (s) => `Wir haben ${s} gesperrt`,
      application_suspension: (a) => `Wir haben deine Anwendung ${a} gesperrt`,
    },
    effects: {
      warning:
        'An deinem Konto ändert sich nichts, aber die Verwarnung bleibt darin vermerkt. Wenn es wieder passiert, kann die nächste Entscheidung strenger ausfallen.',
      content_removal: 'Niemand kann es mehr sehen. Dein Konto funktioniert wie gewohnt.',
      display_name: 'Jetzt wird dein Benutzername angezeigt. Dein Konto funktioniert wie gewohnt.',
      discovery_listing:
        'Er erscheint nicht mehr in Entdecken. Mitglieder und Einladungen bleiben, wie sie sind.',
      limitHead: (d) => `Bis ${d}:`,
      limits: {
        direct_messages:
          'kannst du keine Direktnachrichten öffnen und weder in ihnen noch in Gruppen schreiben oder anrufen.',
        friend_requests: 'kannst du keine Freundschaftsanfragen senden.',
        reports:
          'kannst du nichts melden. Einspruch gegen diese Entscheidung kannst du trotzdem einlegen.',
        purchases:
          'kannst du keine Pläne, Tiers und keinen Overture Pass kaufen. Was du schon hast, bleibt, und du kannst es kündigen.',
      },
      limitFoot: 'Alles andere funktioniert wie gewohnt.',
      suspension: (d) =>
        `Bis ${d} kannst du Klang nicht nutzen, nur diese Entscheidung ansehen und Einspruch einlegen. Du kannst auch kein anderes Konto erstellen.`,
      ban: 'Du kannst Klang nicht mehr nutzen, weder mit diesem Konto noch mit einem anderen.',
      guild_suspension:
        'Niemand kann ihn sehen oder beitreten, bis wir die Sperre aufheben. Dein Konto funktioniert wie gewohnt.',
      application_suspension:
        'Der Bot der Anwendung funktioniert ab sofort nicht mehr: Sein Token ist ungültig, und er bleibt auf seinen Servern, ohne etwas zu tun, bis wir die Sperre aufheben. Dein Konto funktioniert wie gewohnt.',
    },
    rules: {
      'rules-child-safety': 'Der Schutz von Minderjährigen',
      'rules-illegal': 'Illegale Inhalte oder Aktivitäten',
      'rules-harassment': 'Belästigung, Drohungen, Hass oder Gewalt',
      'rules-privacy': 'Persönliche Daten oder intime Bilder anderer Menschen',
      'rules-self-harm': 'Selbstverletzung oder Suizid fördern',
      'rules-spam': 'Spam, Betrug, Identitätsdiebstahl und Schadsoftware',
      'rules-recording': 'Menschen ohne ihr Wissen aufnehmen',
      'rules-ip': 'Urheberrecht, Marken und andere Rechte',
      'rules-platform': 'Den Dienst angreifen oder seine Grenzen umgehen',
      'account-names': 'Namen, die sich als jemand anderes ausgeben oder beleidigen',
      edad: 'Mindestalter',
      'rules-report-abuse': 'Meldungen missbrauchen',
      'rules-sanction-evasion': 'Eine Entscheidung des Teams umgehen',
      'rules-sexual-content': 'Explizite sexuelle Inhalte für alle sichtbar',
      'rules-graphic-violence': 'Explizite Gewalt',
    },
    rule: (r) => `Warum: ${r}. Das ist eine unserer Regeln:`,
    ruleRestricted: 'Warum: ein Verstoß gegen die Nutzungsbedingungen von Klang:',
    where: {
      inServer: (c, s) => `${c} auf ${s}`,
      dm: 'einer Direktnachricht',
      group: 'einer Gruppe',
      more: (n) => `${String(n)} ${n === 1 ? 'weiteren Ort' : 'weiteren Orten'}`,
    },
    facts: {
      one: (w, d) => `Die Nachricht, die du am ${d} in ${w} geschrieben hast.`,
      many: (n, w, f, t) => `${String(n)} Nachrichten in ${w}, zwischen dem ${f} und dem ${t}.`,
      reduced: (n, p, m) =>
        `${n === 1 ? 'Eine Nachricht' : `${String(n)} Nachrichten`} in ${p}, im ${m}.`,
      webhookOne: (h, w, d) => `Die Nachricht, die der Webhook ${h} am ${d} in ${w} gepostet hat.`,
      webhookMany: (n, h, w, f, t) =>
        `${String(n)} Nachrichten, die der Webhook ${h} in ${w} gepostet hat, zwischen dem ${f} und dem ${t}.`,
      piece: (d) => `So, wie es am ${d} aussah.`,
      basedOn: (n, w, f, t) =>
        n === 1
          ? `Wegen einer Nachricht in ${w} am ${f}.`
          : `Wegen ${String(n)} Nachrichten in ${w}, zwischen dem ${f} und dem ${t}.`,
    },
    process: {
      report: 'Eine Person aus dem Klang-Team hat das nach Prüfung einer Meldung entschieden.',
      staff_review: 'Eine Person aus dem Klang-Team hat das bei einer eigenen Prüfung entschieden.',
      appeal:
        'Eine Person aus dem Klang-Team hat das bei der Prüfung deines Einspruchs entschieden.',
      automated: 'Ein automatisches System hat es zuerst erkannt; entschieden hat ein Mensch.',
    },
    appeal:
      'Wenn du meinst, dass wir uns geirrt haben, kannst du hier einmal Einspruch einlegen. Das Team prüft ihn und sagt dir, wie es ausgegangen ist.',
    appealed:
      'Du hast gegen diese Entscheidung schon Einspruch eingelegt. Wir sagen dir, wie es ausgeht.',
    redress:
      'Du kannst dich auch an eine nach dem Gesetz über digitale Dienste zertifizierte außergerichtliche Streitbeilegungsstelle oder an die Gerichte wenden.',
    reference: (id, d) => `Entscheidung ${id} · ${d}`,
    lifted: (d) => `Wir haben diese Entscheidung am ${d} aufgehoben.`,
    liftedRemoval:
      'Was entfernt wurde, können wir nicht wiederherstellen, aber du kannst es erneut veröffentlichen.',
  },
  it: {
    title: {
      warning: 'Un avviso del team di Klang',
      messages: (n) =>
        n === 1 ? 'Abbiamo rimosso un tuo messaggio' : `Abbiamo rimosso ${String(n)} tuoi messaggi`,
      webhook_message: (n, w) =>
        n === 1
          ? `Abbiamo rimosso un messaggio del webhook ${w}`
          : `Abbiamo rimosso ${String(n)} messaggi del webhook ${w}`,
      avatar: 'Abbiamo rimosso il tuo avatar',
      banner: 'Abbiamo rimosso il tuo banner',
      bio: 'Abbiamo rimosso la tua bio',
      display_name: 'Abbiamo rimosso il tuo nome visualizzato',
      pronouns: 'Abbiamo rimosso i tuoi pronomi',
      links: 'Abbiamo rimosso i link dal tuo profilo',
      server_avatar: (s) => `Abbiamo rimosso il tuo avatar su ${s}`,
      server_banner: (s) => `Abbiamo rimosso il tuo banner su ${s}`,
      server_bio: (s) => `Abbiamo rimosso la tua bio su ${s}`,
      guild_icon: (s) => `Abbiamo rimosso l’icona di ${s}`,
      guild_banner: (s) => `Abbiamo rimosso il banner di ${s}`,
      discovery_listing: (s) => `Abbiamo tolto ${s} da Esplora`,
      feature_limit: 'Abbiamo limitato alcune funzioni del tuo account',
      suspension: 'Il tuo account è sospeso',
      ban: 'Il tuo account è stato chiuso',
      guild_suspension: (s) => `Abbiamo sospeso ${s}`,
      application_suspension: (a) => `Abbiamo sospeso la tua applicazione ${a}`,
    },
    effects: {
      warning:
        'Sul tuo account non cambia nulla, ma l’avviso resta registrato. Se succede di nuovo, la prossima decisione potrebbe essere più grave.',
      content_removal: 'Non lo vede più nessuno. Il tuo account funziona come sempre.',
      display_name: 'Ora si vede il tuo nome utente. Il tuo account funziona come sempre.',
      discovery_listing: 'Non compare più in Esplora. I membri e gli inviti restano come sono.',
      limitHead: (d) => `Fino al ${d}:`,
      limits: {
        direct_messages:
          'non puoi aprire messaggi diretti, né scrivere o chiamare lì o nei gruppi.',
        friend_requests: 'non puoi inviare richieste di amicizia.',
        reports: 'non puoi fare segnalazioni. Puoi comunque fare ricorso contro questa decisione.',
        purchases:
          'non puoi acquistare piani, tier né l’Overture Pass. Quello che hai già resta, e puoi annullarlo.',
      },
      limitFoot: 'Tutto il resto funziona come sempre.',
      suspension: (d) =>
        `Fino al ${d} non puoi usare Klang: puoi solo vedere questa decisione e fare ricorso. Non puoi nemmeno creare un altro account.`,
      ban: 'Non puoi più usare Klang, né con questo account né con un altro.',
      guild_suspension:
        'Nessuno può vederlo né entrarci finché non revochiamo la sospensione. Il tuo account funziona come sempre.',
      application_suspension:
        'Il suo bot ha smesso subito di funzionare: il token non vale più, e resta nei suoi server senza fare nulla finché non revochiamo la sospensione. Il tuo account funziona come sempre.',
    },
    rules: {
      'rules-child-safety': 'La sicurezza dei minori',
      'rules-illegal': 'Contenuti o attività illegali',
      'rules-harassment': 'Molestie, minacce, odio o violenza',
      'rules-privacy': 'Dati personali o immagini intime di altre persone',
      'rules-self-harm': 'Promuovere l’autolesionismo o il suicidio',
      'rules-spam': 'Spam, truffe, furti d’identità e software dannosi',
      'rules-recording': 'Registrare altre persone a loro insaputa',
      'rules-ip': 'Diritto d’autore, marchi e altri diritti',
      'rules-platform': 'Attaccare il servizio o aggirarne i limiti',
      'account-names': 'Nomi che si spacciano per altri o che offendono',
      edad: 'Età minima',
      'rules-report-abuse': 'Abusare delle segnalazioni',
      'rules-sanction-evasion': 'Aggirare una decisione del team',
      'rules-sexual-content': 'Contenuti sessuali espliciti in vista di tutti',
      'rules-graphic-violence': 'Violenza esplicita',
    },
    rule: (r) => `Perché: ${r}. È una delle nostre regole:`,
    ruleRestricted: 'Perché: violazione dei termini di servizio di Klang:',
    where: {
      inServer: (c, s) => `${c} su ${s}`,
      dm: 'un messaggio diretto',
      group: 'un gruppo',
      more: (n) => `${String(n)} ${n === 1 ? 'altro posto' : 'altri posti'}`,
    },
    facts: {
      one: (w, d) => `Il messaggio che hai scritto in ${w} il ${d}.`,
      many: (n, w, f, t) => `${String(n)} messaggi in ${w}, tra il ${f} e il ${t}.`,
      reduced: (n, p, m) =>
        `${n === 1 ? 'Un messaggio' : `${String(n)} messaggi`} in ${p}, a ${m}.`,
      webhookOne: (h, w, d) => `Il messaggio che il webhook ${h} ha pubblicato in ${w} il ${d}.`,
      webhookMany: (n, h, w, f, t) =>
        `${String(n)} messaggi pubblicati dal webhook ${h} in ${w}, tra il ${f} e il ${t}.`,
      piece: (d) => `Com’era il ${d}.`,
      basedOn: (n, w, f, t) =>
        n === 1
          ? `Per un messaggio in ${w}, il ${f}.`
          : `Per ${String(n)} messaggi in ${w}, tra il ${f} e il ${t}.`,
    },
    process: {
      report: 'L’ha deciso una persona del team di Klang dopo aver esaminato una segnalazione.',
      staff_review: 'L’ha deciso una persona del team di Klang durante una propria verifica.',
      appeal: 'L’ha deciso una persona del team di Klang esaminando il tuo ricorso.',
      automated: 'L’ha rilevato prima un sistema automatico; la decisione l’ha presa una persona.',
    },
    appeal:
      'Se pensi che ci siamo sbagliati, puoi fare ricorso una volta, da qui. Il team lo esaminerà e ti farà sapere l’esito.',
    appealed: 'Hai già fatto ricorso contro questa decisione. Ti faremo sapere l’esito.',
    redress:
      'Puoi anche rivolgerti a un organismo di risoluzione extragiudiziale delle controversie certificato ai sensi del regolamento sui servizi digitali, o ai tribunali.',
    reference: (id, d) => `Decisione ${id} · ${d}`,
    lifted: (d) => `Abbiamo revocato questa decisione il ${d}.`,
    liftedRemoval:
      'Non possiamo ripristinare ciò che è stato rimosso, ma puoi pubblicarlo di nuovo.',
  },
  ja: {
    title: {
      warning: 'Klang チームからの警告',
      messages: (n) =>
        n === 1
          ? 'あなたのメッセージを1件削除しました'
          : `あなたのメッセージを${String(n)}件削除しました`,
      webhook_message: (n, w) => `Webhook「${w}」のメッセージを${String(n)}件削除しました`,
      avatar: 'あなたのアバターを削除しました',
      banner: 'あなたのバナーを削除しました',
      bio: 'あなたの自己紹介を削除しました',
      display_name: 'あなたの表示名を削除しました',
      pronouns: 'あなたの代名詞を削除しました',
      links: 'あなたのプロフィールのリンクを削除しました',
      server_avatar: (s) => `${s} でのあなたのアバターを削除しました`,
      server_banner: (s) => `${s} でのあなたのバナーを削除しました`,
      server_bio: (s) => `${s} でのあなたの自己紹介を削除しました`,
      guild_icon: (s) => `${s} のアイコンを削除しました`,
      guild_banner: (s) => `${s} のバナーを削除しました`,
      discovery_listing: (s) => `${s} を「見つける」から外しました`,
      feature_limit: 'あなたのアカウントの一部の機能を制限しました',
      suspension: 'あなたのアカウントは停止されています',
      ban: 'あなたのアカウントは閉鎖されました',
      guild_suspension: (s) => `${s} を停止しました`,
      application_suspension: (a) => `アプリケーション ${a} を停止しました`,
    },
    effects: {
      warning:
        'アカウントには何も変わりませんが、この警告は記録に残ります。同じことが繰り返されると、次の判断はより重くなる場合があります。',
      content_removal: 'もう誰にも表示されません。アカウントはこれまでどおり使えます。',
      display_name: '代わりにユーザー名が表示されます。アカウントはこれまでどおり使えます。',
      discovery_listing: '「見つける」には表示されなくなりました。メンバーと招待はそのままです。',
      limitHead: (d) => `${d}まで:`,
      limits: {
        direct_messages:
          'ダイレクトメッセージを開いたり、ダイレクトメッセージやグループで書き込んだり通話したりできません。',
        friend_requests: 'フレンド申請を送れません。',
        reports: '報告できません。この判断への異議申し立てはできます。',
        purchases:
          'プラン、ティア、Overture Pass を購入できません。すでに持っているものはそのままで、キャンセルもできます。',
      },
      limitFoot: 'それ以外はこれまでどおり使えます。',
      suspension: (d) =>
        `${d}まで Klang を使えません。この判断を確認し、異議を申し立てることだけができます。別のアカウントも作成できません。`,
      ban: 'このアカウントでも別のアカウントでも、Klang を再び使うことはできません。',
      guild_suspension:
        '停止を解除するまで、誰も表示したり参加したりできません。あなたのアカウントはこれまでどおり使えます。',
      application_suspension:
        'ボットはすぐに動かなくなりました。トークンは無効になり、停止を解除するまで、サーバーに残ったまま何もできません。あなたのアカウントはこれまでどおり使えます。',
    },
    rules: {
      'rules-child-safety': '未成年者の安全',
      'rules-illegal': '違法なコンテンツや活動',
      'rules-harassment': '嫌がらせ、脅迫、ヘイト、暴力',
      'rules-privacy': '他人の個人情報や私的な画像',
      'rules-self-harm': '自傷行為や自殺を助長すること',
      'rules-spam': 'スパム、詐欺、なりすまし、マルウェア',
      'rules-recording': '本人に知らせずに録音・録画すること',
      'rules-ip': '著作権、商標、その他の権利',
      'rules-platform': 'サービスへの攻撃や制限の回避',
      'account-names': 'なりすましや不快な名前',
      edad: '最低年齢',
      'rules-report-abuse': '報告の乱用',
      'rules-sanction-evasion': 'チームの判断を回避すること',
      'rules-sexual-content': '誰もが見られる場所での露骨な性的コンテンツ',
      'rules-graphic-violence': '露骨な暴力表現',
    },
    rule: (r) => `理由: ${r}。これは私たちのルールのひとつです:`,
    ruleRestricted: '理由: Klang の利用規約への違反:',
    where: {
      inServer: (c, s) => `${s} の ${c}`,
      dm: 'ダイレクトメッセージ',
      group: 'グループ',
      more: (n) => `ほか${String(n)}か所`,
    },
    facts: {
      one: (w, d) => `${d}に${w}で書き込んだメッセージ。`,
      many: (n, w, f, t) => `${f}から${t}までの間に${w}で書き込んだ${String(n)}件のメッセージ。`,
      reduced: (n, p, m) => `${m}に${p}で書き込んだ${String(n)}件のメッセージ。`,
      webhookOne: (h, w, d) => `${d}にWebhook「${h}」が${w}に投稿したメッセージ。`,
      webhookMany: (n, h, w, f, t) =>
        `${f}から${t}までの間にWebhook「${h}」が${w}に投稿した${String(n)}件のメッセージ。`,
      piece: (d) => `${d}時点の表示内容。`,
      basedOn: (n, w, f, t) =>
        n === 1
          ? `${f}に${w}で書き込んだ1件のメッセージによるものです。`
          : `${f}から${t}までの間に${w}で書き込んだ${String(n)}件のメッセージによるものです。`,
    },
    process: {
      report: 'Klang チームの担当者が報告を確認したうえで判断しました。',
      staff_review: 'Klang チームの担当者が独自の確認により判断しました。',
      appeal: 'Klang チームの担当者があなたの異議申し立てを確認して判断しました。',
      automated: '最初に検知したのは自動システムですが、判断したのは人です。',
    },
    appeal:
      '判断が誤っていると思われる場合は、ここから1回だけ異議を申し立てられます。チームが確認し、結果をお知らせします。',
    appealed: 'この判断にはすでに異議を申し立てています。結果をお知らせします。',
    redress:
      'デジタルサービス法に基づいて認証された裁判外紛争解決機関や、裁判所に申し立てることもできます。',
    reference: (id, d) => `判断 ${id} · ${d}`,
    lifted: (d) => `${d}にこの判断を取り消しました。`,
    liftedRemoval: '削除したものを元に戻すことはできませんが、もう一度投稿することはできます。',
  },
  pl: {
    title: {
      warning: 'Ostrzeżenie od zespołu Klang',
      messages: (n) =>
        n === 1
          ? 'Usunęliśmy jedną z twoich wiadomości'
          : `Usunęliśmy ${plural('pl', n, { few: '# twoje wiadomości', other: '# twoich wiadomości' })}`,
      webhook_message: (n, w) =>
        n === 1
          ? `Usunęliśmy wiadomość webhooka ${w}`
          : `Usunęliśmy ${plural('pl', n, { few: '# wiadomości', other: '# wiadomości' })} webhooka ${w}`,
      avatar: 'Usunęliśmy twój awatar',
      banner: 'Usunęliśmy twój baner',
      bio: 'Usunęliśmy twój opis',
      display_name: 'Usunęliśmy twoją wyświetlaną nazwę',
      pronouns: 'Usunęliśmy twoje zaimki',
      links: 'Usunęliśmy linki z twojego profilu',
      server_avatar: (s) => `Usunęliśmy twój awatar na serwerze ${s}`,
      server_banner: (s) => `Usunęliśmy twój baner na serwerze ${s}`,
      server_bio: (s) => `Usunęliśmy twój opis na serwerze ${s}`,
      guild_icon: (s) => `Usunęliśmy ikonę serwera ${s}`,
      guild_banner: (s) => `Usunęliśmy baner serwera ${s}`,
      discovery_listing: (s) => `Usunęliśmy serwer ${s} z Odkrywaj`,
      feature_limit: 'Ograniczyliśmy niektóre funkcje twojego konta',
      suspension: 'Twoje konto jest zawieszone',
      ban: 'Twoje konto zostało zamknięte',
      guild_suspension: (s) => `Zawiesiliśmy serwer ${s}`,
      application_suspension: (a) => `Zawiesiliśmy Twoją aplikację ${a}`,
    },
    effects: {
      warning:
        'Na twoim koncie nic się nie zmienia, ale ostrzeżenie zostaje w nim zapisane. Jeśli to się powtórzy, następna decyzja może być poważniejsza.',
      content_removal: 'Nikt już tego nie widzi. Twoje konto działa jak zwykle.',
      display_name: 'Teraz widać twoją nazwę użytkownika. Twoje konto działa jak zwykle.',
      discovery_listing:
        'Nie pojawia się już w Odkrywaj. Członkowie i zaproszenia zostają bez zmian.',
      limitHead: (d) => `Do ${d}:`,
      limits: {
        direct_messages:
          'nie możesz otwierać wiadomości prywatnych ani pisać lub dzwonić w nich ani w grupach.',
        friend_requests: 'nie możesz wysyłać zaproszeń do znajomych.',
        reports: 'nie możesz zgłaszać. Odwołać się od tej decyzji nadal możesz.',
        purchases:
          'nie możesz kupować planów, tierów ani Overture Pass. To, co już masz, zostaje, i możesz to anulować.',
      },
      limitFoot: 'Cała reszta działa jak zwykle.',
      suspension: (d) =>
        `Do ${d} nie możesz korzystać z Klang, tylko zobaczyć tę decyzję i się od niej odwołać. Nie możesz też założyć innego konta.`,
      ban: 'Nie możesz już korzystać z Klang, ani tym kontem, ani innym.',
      guild_suspension:
        'Nikt go nie widzi ani nie może do niego dołączyć, dopóki tego nie cofniemy. Twoje konto działa jak zwykle.',
      application_suspension:
        'Jej bot od razu przestał działać: jego token jest już nieważny, a on zostaje na swoich serwerach, nic nie robiąc, dopóki tego nie cofniemy. Twoje konto działa jak zwykle.',
    },
    rules: {
      'rules-child-safety': 'Bezpieczeństwo dzieci',
      'rules-illegal': 'Nielegalne treści lub działania',
      'rules-harassment': 'Nękanie, groźby, nienawiść lub przemoc',
      'rules-privacy': 'Dane osobowe lub intymne zdjęcia innej osoby',
      'rules-self-harm': 'Promowanie samookaleczeń lub samobójstwa',
      'rules-spam': 'Spam, oszustwa, podszywanie się i złośliwe oprogramowanie',
      'rules-recording': 'Nagrywanie innych bez ich wiedzy',
      'rules-ip': 'Prawa autorskie, znaki towarowe i inne prawa',
      'rules-platform': 'Atakowanie usługi lub obchodzenie jej ograniczeń',
      'account-names': 'Nazwy, które podszywają się pod kogoś lub obrażają',
      edad: 'Minimalny wiek',
      'rules-report-abuse': 'Nadużywanie zgłoszeń',
      'rules-sanction-evasion': 'Obchodzenie decyzji zespołu',
      'rules-sexual-content': 'Treści o wyraźnie seksualnym charakterze widoczne dla wszystkich',
      'rules-graphic-violence': 'Drastyczna przemoc',
    },
    rule: (r) => `Dlaczego: ${r}. To jedna z naszych zasad:`,
    ruleRestricted: 'Dlaczego: naruszenie warunków korzystania z Klang:',
    where: {
      inServer: (c, s) => `${c} na serwerze ${s}`,
      dm: 'wiadomości prywatnej',
      group: 'grupie',
      more: (n) => plural('pl', n, { one: 'jeszcze # miejscu', other: 'jeszcze # miejscach' }),
    },
    facts: {
      one: (w, d) => `Wiadomość, którą napisałeś(-aś) w ${w} ${d}.`,
      many: (n, w, f, t) =>
        `${plural('pl', n, { few: '# wiadomości', other: '# wiadomości' })} w ${w}, od ${f} do ${t}.`,
      reduced: (n, p, m) =>
        `${n === 1 ? 'Jedna wiadomość' : plural('pl', n, { few: '# wiadomości', other: '# wiadomości' })} w ${p}, w okresie: ${m}.`,
      webhookOne: (h, w, d) => `Wiadomość, którą webhook ${h} opublikował w ${w} ${d}.`,
      webhookMany: (n, h, w, f, t) =>
        `${plural('pl', n, { few: '# wiadomości opublikowane', other: '# wiadomości opublikowanych' })} przez webhook ${h} w ${w}, od ${f} do ${t}.`,
      piece: (d) => `Tak, jak wyglądało ${d}.`,
      basedOn: (n, w, f, t) =>
        n === 1
          ? `Z powodu jednej wiadomości w ${w}, ${f}.`
          : `Z powodu ${String(n)} wiadomości w ${w}, od ${f} do ${t}.`,
    },
    process: {
      report: 'Zdecydowała o tym osoba z zespołu Klang po przejrzeniu zgłoszenia.',
      staff_review: 'Zdecydowała o tym osoba z zespołu Klang podczas własnej weryfikacji.',
      appeal: 'Zdecydowała o tym osoba z zespołu Klang, rozpatrując twoje odwołanie.',
      automated: 'Najpierw wykrył to system automatyczny; decyzję podjął człowiek.',
    },
    appeal:
      'Jeśli uważasz, że się pomyliliśmy, możesz odwołać się raz, stąd. Zespół to rozpatrzy i poinformuje cię o wyniku.',
    appealed: 'Ta decyzja ma już twoje odwołanie. Poinformujemy cię o wyniku.',
    redress:
      'Możesz też zwrócić się do pozasądowego organu rozstrzygania sporów certyfikowanego na podstawie aktu o usługach cyfrowych albo do sądu.',
    reference: (id, d) => `Decyzja ${id} · ${d}`,
    lifted: (d) => `Cofnęliśmy tę decyzję ${d}.`,
    liftedRemoval:
      'Nie możemy przywrócić tego, co zostało usunięte, ale możesz opublikować to ponownie.',
  },
  ru: {
    title: {
      warning: 'Предупреждение от команды Klang',
      messages: (n) =>
        n === 1
          ? 'Мы удалили одно ваше сообщение'
          : `Мы удалили ${plural('ru', n, { one: '# ваше сообщение', few: '# ваших сообщения', other: '# ваших сообщений' })}`,
      webhook_message: (n, w) =>
        n === 1
          ? `Мы удалили одно сообщение вебхука ${w}`
          : `Мы удалили ${plural('ru', n, { one: '# сообщение', few: '# сообщения', other: '# сообщений' })} вебхука ${w}`,
      avatar: 'Мы удалили ваш аватар',
      banner: 'Мы удалили ваш баннер',
      bio: 'Мы удалили ваше описание',
      display_name: 'Мы удалили ваше отображаемое имя',
      pronouns: 'Мы удалили ваши местоимения',
      links: 'Мы удалили ссылки из вашего профиля',
      server_avatar: (s) => `Мы удалили ваш аватар на сервере ${s}`,
      server_banner: (s) => `Мы удалили ваш баннер на сервере ${s}`,
      server_bio: (s) => `Мы удалили ваше описание на сервере ${s}`,
      guild_icon: (s) => `Мы удалили значок сервера ${s}`,
      guild_banner: (s) => `Мы удалили баннер сервера ${s}`,
      discovery_listing: (s) => `Мы убрали сервер ${s} из «Обзора»`,
      feature_limit: 'Мы ограничили некоторые функции вашего аккаунта',
      suspension: 'Ваш аккаунт заблокирован',
      ban: 'Ваш аккаунт закрыт',
      guild_suspension: (s) => `Мы заблокировали сервер ${s}`,
      application_suspension: (a) => `Мы заблокировали ваше приложение ${a}`,
    },
    effects: {
      warning:
        'В вашем аккаунте ничего не меняется, но предупреждение в нём сохраняется. Если это повторится, следующее решение может быть строже.',
      content_removal: 'Больше никто этого не видит. Ваш аккаунт работает как обычно.',
      display_name: 'Теперь показывается ваше имя пользователя. Ваш аккаунт работает как обычно.',
      discovery_listing:
        'Он больше не показывается в «Обзоре». Участники и приглашения остаются как есть.',
      limitHead: (d) => `До ${d}:`,
      limits: {
        direct_messages:
          'вы не можете открывать личные сообщения, а также писать и звонить в них и в группах.',
        friend_requests: 'вы не можете отправлять заявки в друзья.',
        reports: 'вы не можете отправлять жалобы. Обжаловать это решение можно.',
        purchases:
          'вы не можете покупать планы, тиры и Overture Pass. То, что у вас уже есть, остаётся, и это можно отменить.',
      },
      limitFoot: 'Всё остальное работает как обычно.',
      suspension: (d) =>
        `До ${d} вы не можете пользоваться Klang: только посмотреть это решение и обжаловать его. Создать другой аккаунт тоже нельзя.`,
      ban: 'Вы больше не можете пользоваться Klang ни с этим аккаунтом, ни с другим.',
      guild_suspension:
        'Никто не видит его и не может в него войти, пока мы не снимем блокировку. Ваш аккаунт работает как обычно.',
      application_suspension:
        'Его бот сразу перестал работать: токен больше не действует, а сам бот остаётся на своих серверах, ничего не делая, пока мы не снимем блокировку. Ваш аккаунт работает как обычно.',
    },
    rules: {
      'rules-child-safety': 'Безопасность детей',
      'rules-illegal': 'Незаконный контент или деятельность',
      'rules-harassment': 'Травля, угрозы, ненависть или насилие',
      'rules-privacy': 'Чужие личные данные или интимные изображения',
      'rules-self-harm': 'Пропаганда самоповреждения или самоубийства',
      'rules-spam': 'Спам, мошенничество, выдача себя за других и вредоносные программы',
      'rules-recording': 'Запись людей без их ведома',
      'rules-ip': 'Авторские права, товарные знаки и другие права',
      'rules-platform': 'Атаки на сервис или обход его ограничений',
      'account-names': 'Имена, выдающие себя за других или оскорбительные',
      edad: 'Минимальный возраст',
      'rules-report-abuse': 'Злоупотребление жалобами',
      'rules-sanction-evasion': 'Обход решения команды',
      'rules-sexual-content': 'Откровенный сексуальный контент на виду у всех',
      'rules-graphic-violence': 'Откровенное насилие',
    },
    rule: (r) => `Почему: ${r}. Это одно из наших правил:`,
    ruleRestricted: 'Почему: нарушение условий использования Klang:',
    where: {
      inServer: (c, s) => `${c} на сервере ${s}`,
      dm: 'личном сообщении',
      group: 'группе',
      more: (n) => `ещё ${plural('ru', n, { one: '# месте', other: '# местах' })}`,
    },
    facts: {
      one: (w, d) => `Сообщение, которое вы написали в ${w} ${d}.`,
      many: (n, w, f, t) =>
        `${plural('ru', n, { one: '# сообщение', few: '# сообщения', other: '# сообщений' })} в ${w}, с ${f} по ${t}.`,
      reduced: (n, p, m) =>
        `${n === 1 ? 'Одно сообщение' : plural('ru', n, { one: '# сообщение', few: '# сообщения', other: '# сообщений' })} в ${p}, период: ${m}.`,
      webhookOne: (h, w, d) => `Сообщение, которое вебхук ${h} опубликовал в ${w} ${d}.`,
      webhookMany: (n, h, w, f, t) =>
        `${plural('ru', n, { one: '# сообщение', few: '# сообщения', other: '# сообщений' })} от вебхука ${h} в ${w}, с ${f} по ${t}.`,
      piece: (d) => `Так, как это выглядело ${d}.`,
      basedOn: (n, w, f, t) =>
        n === 1
          ? `Из-за одного сообщения в ${w}, ${f}.`
          : `Из-за ${plural('ru', n, { one: '# сообщения', other: '# сообщений' })} в ${w}, с ${f} по ${t}.`,
    },
    process: {
      report: 'Это решение принял сотрудник команды Klang после проверки жалобы.',
      staff_review: 'Это решение принял сотрудник команды Klang в ходе собственной проверки.',
      appeal: 'Это решение принял сотрудник команды Klang при рассмотрении вашей апелляции.',
      automated: 'Сначала это заметила автоматическая система; решение принял человек.',
    },
    appeal:
      'Если вы считаете, что мы ошиблись, вы можете один раз обжаловать решение отсюда. Команда рассмотрит апелляцию и сообщит вам результат.',
    appealed: 'Вы уже обжаловали это решение. Мы сообщим вам результат.',
    redress:
      'Вы также можете обратиться в орган внесудебного урегулирования споров, сертифицированный по Регламенту о цифровых услугах ЕС, или в суд.',
    reference: (id, d) => `Решение ${id} · ${d}`,
    lifted: (d) => `Мы отменили это решение ${d}.`,
    liftedRemoval: 'Мы не можем вернуть удалённое, но вы можете опубликовать это снова.',
  },
  tr: {
    title: {
      warning: 'Klang ekibinden bir uyarı',
      messages: (n) => (n === 1 ? 'Bir mesajını kaldırdık' : `${String(n)} mesajını kaldırdık`),
      webhook_message: (n, w) =>
        n === 1
          ? `${w} webhook’unun bir mesajını kaldırdık`
          : `${w} webhook’unun ${String(n)} mesajını kaldırdık`,
      avatar: 'Avatarını kaldırdık',
      banner: 'Bannerını kaldırdık',
      bio: 'Biyografini kaldırdık',
      display_name: 'Görünen adını kaldırdık',
      pronouns: 'Zamirlerini kaldırdık',
      links: 'Profilindeki bağlantıları kaldırdık',
      server_avatar: (s) => `${s} sunucusundaki avatarını kaldırdık`,
      server_banner: (s) => `${s} sunucusundaki bannerını kaldırdık`,
      server_bio: (s) => `${s} sunucusundaki biyografini kaldırdık`,
      guild_icon: (s) => `${s} sunucusunun simgesini kaldırdık`,
      guild_banner: (s) => `${s} sunucusunun bannerını kaldırdık`,
      discovery_listing: (s) => `${s} sunucusunu Keşfet’ten çıkardık`,
      feature_limit: 'Hesabının bazı özelliklerini sınırladık',
      suspension: 'Hesabın askıya alındı',
      ban: 'Hesabın kapatıldı',
      guild_suspension: (s) => `${s} sunucusunu askıya aldık`,
      application_suspension: (a) => `${a} uygulamanı askıya aldık`,
    },
    effects: {
      warning:
        'Hesabında hiçbir şey değişmiyor ama uyarı hesabında kayıtlı kalıyor. Tekrar olursa bir sonraki karar daha ağır olabilir.',
      content_removal: 'Artık kimse göremiyor. Hesabın her zamanki gibi çalışıyor.',
      display_name: 'Artık kullanıcı adın görünüyor. Hesabın her zamanki gibi çalışıyor.',
      discovery_listing: 'Artık Keşfet’te görünmüyor. Üyeleri ve davetleri olduğu gibi kalıyor.',
      limitHead: (d) => `${d} tarihine kadar:`,
      limits: {
        direct_messages:
          'özel mesaj açamaz, özel mesajlarda ve gruplarda yazamaz ya da arama yapamazsın.',
        friend_requests: 'arkadaşlık isteği gönderemezsin.',
        reports: 'bildirim yapamazsın. Bu karara yine de itiraz edebilirsin.',
        purchases:
          'plan, tier ya da Overture Pass satın alamazsın. Zaten sahip olduğun şeyler kalır ve onları iptal edebilirsin.',
      },
      limitFoot: 'Geri kalan her şey her zamanki gibi çalışıyor.',
      suspension: (d) =>
        `${d} tarihine kadar Klang’ı kullanamazsın; yalnızca bu kararı görebilir ve itiraz edebilirsin. Başka bir hesap da açamazsın.`,
      ban: 'Klang’ı ne bu hesapla ne de başka bir hesapla bir daha kullanamazsın.',
      guild_suspension:
        'Biz kaldırana kadar kimse onu göremez ve katılamaz. Hesabın her zamanki gibi çalışıyor.',
      application_suspension:
        'Botu hemen çalışmayı bıraktı: tokenı artık geçmiyor ve biz bunu kaldırana kadar sunucularında hiçbir şey yapmadan kalıyor. Hesabın her zamanki gibi çalışıyor.',
    },
    rules: {
      'rules-child-safety': 'Çocukların güvenliği',
      'rules-illegal': 'Yasa dışı içerik veya faaliyet',
      'rules-harassment': 'Taciz, tehdit, nefret veya şiddet',
      'rules-privacy': 'Başkasının kişisel verileri veya mahrem görüntüleri',
      'rules-self-harm': 'Kendine zarar vermeyi veya intiharı teşvik etmek',
      'rules-spam': 'Spam, dolandırıcılık, kimliğe bürünme ve kötü amaçlı yazılım',
      'rules-recording': 'İnsanları haberleri olmadan kaydetmek',
      'rules-ip': 'Telif hakları, markalar ve diğer haklar',
      'rules-platform': 'Hizmete saldırmak veya sınırlarını aşmaya çalışmak',
      'account-names': 'Başkasını taklit eden veya rahatsız edici adlar',
      edad: 'Asgari yaş',
      'rules-report-abuse': 'Bildirimleri kötüye kullanmak',
      'rules-sanction-evasion': 'Bir ekip kararını atlatmaya çalışmak',
      'rules-sexual-content': 'Herkesin görebileceği yerlerde açık cinsel içerik',
      'rules-graphic-violence': 'Açık şiddet',
    },
    rule: (r) => `Neden: ${r}. Bu, kurallarımızdan biri:`,
    ruleRestricted: 'Neden: Klang hizmet şartlarının ihlali:',
    where: {
      inServer: (c, s) => `${s} sunucusundaki ${c}`,
      dm: 'bir özel mesaj',
      group: 'bir grup',
      more: (n) => `${String(n)} yer daha`,
    },
    facts: {
      one: (w, d) => `${d} tarihinde ${w} içinde yazdığın mesaj.`,
      many: (n, w, f, t) => `${f} ile ${t} arasında ${w} içinde ${String(n)} mesaj.`,
      reduced: (n, p, m) =>
        `${m} döneminde ${p} içinde ${n === 1 ? 'bir mesaj' : `${String(n)} mesaj`}.`,
      webhookOne: (h, w, d) => `${h} webhook’unun ${d} tarihinde ${w} içinde paylaştığı mesaj.`,
      webhookMany: (n, h, w, f, t) =>
        `${h} webhook’unun ${f} ile ${t} arasında ${w} içinde paylaştığı ${String(n)} mesaj.`,
      piece: (d) => `${d} tarihinde göründüğü haliyle.`,
      basedOn: (n, w, f, t) =>
        n === 1
          ? `${f} tarihinde ${w} içindeki bir mesaj nedeniyle.`
          : `${f} ile ${t} arasında ${w} içindeki ${String(n)} mesaj nedeniyle.`,
    },
    process: {
      report: 'Bunu, bir bildirimi inceledikten sonra Klang ekibinden bir kişi kararlaştırdı.',
      staff_review: 'Bunu, kendi incelemesi sırasında Klang ekibinden bir kişi kararlaştırdı.',
      appeal: 'Bunu, itirazını incelerken Klang ekibinden bir kişi kararlaştırdı.',
      automated: 'Önce otomatik bir sistem fark etti; kararı bir insan verdi.',
    },
    appeal:
      'Hata yaptığımızı düşünüyorsan buradan bir kez itiraz edebilirsin. Ekip inceleyip sonucu sana bildirecek.',
    appealed: 'Bu karara zaten itiraz ettin. Sonucu sana bildireceğiz.',
    redress:
      'Dijital Hizmetler Yasası kapsamında sertifikalı bir mahkeme dışı uyuşmazlık çözüm kuruluşuna ya da mahkemelere de başvurabilirsin.',
    reference: (id, d) => `Karar ${id} · ${d}`,
    lifted: (d) => `Bu kararı ${d} tarihinde kaldırdık.`,
    liftedRemoval: 'Kaldırılanı geri getiremiyoruz ama yeniden paylaşabilirsin.',
  },
};

// --- A bot's content (U20): the notice goes to its application's owner ---

type Piece = 'avatar' | 'banner' | 'bio' | 'display_name';

/**
 * Removing a bot's messages, icon or name (U20, decided on 16 November 2026): the decision is
 * about its application and the notice goes to its owner, so it says "your application's bot",
 * not "you". The rest of the notice (the rule, the process, the appeal) is the same.
 */
interface ApplicationTemplates {
  readonly messages: (count: number, application: string) => string;
  readonly pieces: Readonly<Record<Piece, (application: string) => string>>;
  readonly effects: string;
  readonly effectsName: string;
  readonly one: (where: string, date: string) => string;
  readonly many: (count: number, where: string, from: string, to: string) => string;
}

const APPLICATION: Record<Language, ApplicationTemplates> = {
  en: {
    messages: (n, a) =>
      n === 1
        ? `We’ve removed a message from the bot of your application ${a}`
        : `We’ve removed ${String(n)} messages from the bot of your application ${a}`,
    pieces: {
      avatar: (a) => `We’ve removed the icon of your application ${a}`,
      banner: (a) => `We’ve removed the banner of the bot of your application ${a}`,
      bio: (a) => `We’ve removed the bio of the bot of your application ${a}`,
      display_name: (a) => `We’ve reset the name of your application ${a}`,
    },
    effects: 'No one can see it any more. Your application and its bot work as usual.',
    effectsName:
      'Its bot’s username shows instead, also as the application’s name. Your application and its bot work as usual.',
    one: (w, d) => `The message its bot wrote in ${w} on ${d}.`,
    many: (n, w, f, t) => `${String(n)} messages its bot wrote in ${w}, between ${f} and ${t}.`,
  },
  es: {
    messages: (n, a) =>
      n === 1
        ? `Hemos quitado un mensaje del bot de tu aplicación ${a}`
        : `Hemos quitado ${String(n)} mensajes del bot de tu aplicación ${a}`,
    pieces: {
      avatar: (a) => `Hemos quitado el icono de tu aplicación ${a}`,
      banner: (a) => `Hemos quitado el banner del bot de tu aplicación ${a}`,
      bio: (a) => `Hemos quitado la biografía del bot de tu aplicación ${a}`,
      display_name: (a) => `Hemos restablecido el nombre de tu aplicación ${a}`,
    },
    effects: 'Ya no lo ve nadie. Tu aplicación y su bot siguen funcionando como siempre.',
    effectsName:
      'Ahora se ve el nombre de usuario de su bot, también como nombre de la aplicación. Tu aplicación y su bot siguen funcionando como siempre.',
    one: (w, d) => `El mensaje que escribió su bot en ${w} el ${d}.`,
    many: (n, w, f, t) =>
      `${String(n)} mensajes que escribió su bot en ${w}, entre el ${f} y el ${t}.`,
  },
  'pt-BR': {
    messages: (n, a) =>
      n === 1
        ? `Removemos uma mensagem do bot do seu aplicativo ${a}`
        : `Removemos ${String(n)} mensagens do bot do seu aplicativo ${a}`,
    pieces: {
      avatar: (a) => `Removemos o ícone do seu aplicativo ${a}`,
      banner: (a) => `Removemos o banner do bot do seu aplicativo ${a}`,
      bio: (a) => `Removemos a bio do bot do seu aplicativo ${a}`,
      display_name: (a) => `Redefinimos o nome do seu aplicativo ${a}`,
    },
    effects: 'Ninguém vê mais. Seu aplicativo e o bot dele continuam funcionando normalmente.',
    effectsName:
      'Agora aparece o nome de usuário do bot, também como nome do aplicativo. Seu aplicativo e o bot dele continuam funcionando normalmente.',
    one: (w, d) => `A mensagem que o bot dele escreveu em ${w} em ${d}.`,
    many: (n, w, f, t) =>
      `${String(n)} mensagens que o bot dele escreveu em ${w}, entre ${f} e ${t}.`,
  },
  fr: {
    messages: (n, a) =>
      n === 1
        ? `Nous avons retiré un message du bot de votre application ${a}`
        : `Nous avons retiré ${String(n)} messages du bot de votre application ${a}`,
    pieces: {
      avatar: (a) => `Nous avons retiré l’icône de votre application ${a}`,
      banner: (a) => `Nous avons retiré la bannière du bot de votre application ${a}`,
      bio: (a) => `Nous avons retiré la bio du bot de votre application ${a}`,
      display_name: (a) => `Nous avons réinitialisé le nom de votre application ${a}`,
    },
    effects:
      'Personne ne peut plus le voir. Votre application et son bot fonctionnent normalement.',
    effectsName:
      'Le nom d’utilisateur de son bot s’affiche à la place, aussi comme nom de l’application. Votre application et son bot fonctionnent normalement.',
    one: (w, d) => `Le message écrit par son bot dans ${w} le ${d}.`,
    many: (n, w, f, t) =>
      `${String(n)} messages écrits par son bot dans ${w}, entre le ${f} et le ${t}.`,
  },
  de: {
    messages: (n, a) =>
      n === 1
        ? `Wir haben eine Nachricht des Bots deiner Anwendung ${a} entfernt`
        : `Wir haben ${String(n)} Nachrichten des Bots deiner Anwendung ${a} entfernt`,
    pieces: {
      avatar: (a) => `Wir haben das Symbol deiner Anwendung ${a} entfernt`,
      banner: (a) => `Wir haben das Banner des Bots deiner Anwendung ${a} entfernt`,
      bio: (a) => `Wir haben die Bio des Bots deiner Anwendung ${a} entfernt`,
      display_name: (a) => `Wir haben den Namen deiner Anwendung ${a} zurückgesetzt`,
    },
    effects: 'Niemand kann es mehr sehen. Deine Anwendung und ihr Bot funktionieren wie gewohnt.',
    effectsName:
      'Jetzt wird der Benutzername ihres Bots angezeigt, auch als Name der Anwendung. Deine Anwendung und ihr Bot funktionieren wie gewohnt.',
    one: (w, d) => `Die Nachricht, die ihr Bot am ${d} in ${w} geschrieben hat.`,
    many: (n, w, f, t) =>
      `${String(n)} Nachrichten, die ihr Bot in ${w} geschrieben hat, zwischen dem ${f} und dem ${t}.`,
  },
  it: {
    messages: (n, a) =>
      n === 1
        ? `Abbiamo rimosso un messaggio del bot della tua applicazione ${a}`
        : `Abbiamo rimosso ${String(n)} messaggi del bot della tua applicazione ${a}`,
    pieces: {
      avatar: (a) => `Abbiamo rimosso l’icona della tua applicazione ${a}`,
      banner: (a) => `Abbiamo rimosso il banner del bot della tua applicazione ${a}`,
      bio: (a) => `Abbiamo rimosso la bio del bot della tua applicazione ${a}`,
      display_name: (a) => `Abbiamo reimpostato il nome della tua applicazione ${a}`,
    },
    effects: 'Non lo vede più nessuno. La tua applicazione e il suo bot funzionano come sempre.',
    effectsName:
      'Ora si vede il nome utente del suo bot, anche come nome dell’applicazione. La tua applicazione e il suo bot funzionano come sempre.',
    one: (w, d) => `Il messaggio che il suo bot ha scritto in ${w} il ${d}.`,
    many: (n, w, f, t) =>
      `${String(n)} messaggi che il suo bot ha scritto in ${w}, tra il ${f} e il ${t}.`,
  },
  ja: {
    messages: (n, a) => `アプリケーション ${a} のボットのメッセージを${String(n)}件削除しました`,
    pieces: {
      avatar: (a) => `アプリケーション ${a} のアイコンを削除しました`,
      banner: (a) => `アプリケーション ${a} のボットのバナーを削除しました`,
      bio: (a) => `アプリケーション ${a} のボットの自己紹介を削除しました`,
      display_name: (a) => `アプリケーション ${a} の名前をリセットしました`,
    },
    effects: 'もう誰にも表示されません。アプリケーションとボットはこれまでどおり動きます。',
    effectsName:
      '代わりにボットのユーザー名が、アプリケーション名としても表示されます。アプリケーションとボットはこれまでどおり動きます。',
    one: (w, d) => `${d}にボットが${w}で書き込んだメッセージ。`,
    many: (n, w, f, t) =>
      `${f}から${t}までの間にボットが${w}で書き込んだ${String(n)}件のメッセージ。`,
  },
  pl: {
    messages: (n, a) =>
      n === 1
        ? `Usunęliśmy wiadomość bota Twojej aplikacji ${a}`
        : `Usunęliśmy ${plural('pl', n, { few: '# wiadomości', other: '# wiadomości' })} bota Twojej aplikacji ${a}`,
    pieces: {
      avatar: (a) => `Usunęliśmy ikonę Twojej aplikacji ${a}`,
      banner: (a) => `Usunęliśmy baner bota Twojej aplikacji ${a}`,
      bio: (a) => `Usunęliśmy opis bota Twojej aplikacji ${a}`,
      display_name: (a) => `Przywróciliśmy domyślną nazwę Twojej aplikacji ${a}`,
    },
    effects: 'Nikt już tego nie widzi. Twoja aplikacja i jej bot działają jak zwykle.',
    effectsName:
      'Teraz widać nazwę użytkownika jej bota, również jako nazwę aplikacji. Twoja aplikacja i jej bot działają jak zwykle.',
    one: (w, d) => `Wiadomość, którą jej bot napisał w ${w} ${d}.`,
    many: (n, w, f, t) =>
      `${plural('pl', n, { few: '# wiadomości napisane', other: '# wiadomości napisanych' })} przez jej bota w ${w}, od ${f} do ${t}.`,
  },
  ru: {
    messages: (n, a) =>
      n === 1
        ? `Мы удалили одно сообщение бота вашего приложения ${a}`
        : `Мы удалили ${plural('ru', n, { one: '# сообщение', few: '# сообщения', other: '# сообщений' })} бота вашего приложения ${a}`,
    pieces: {
      avatar: (a) => `Мы удалили значок вашего приложения ${a}`,
      banner: (a) => `Мы удалили баннер бота вашего приложения ${a}`,
      bio: (a) => `Мы удалили описание бота вашего приложения ${a}`,
      display_name: (a) => `Мы сбросили название вашего приложения ${a}`,
    },
    effects: 'Больше никто этого не видит. Ваше приложение и его бот работают как обычно.',
    effectsName:
      'Теперь показывается имя пользователя его бота, в том числе как название приложения. Ваше приложение и его бот работают как обычно.',
    one: (w, d) => `Сообщение, которое его бот написал в ${w} ${d}.`,
    many: (n, w, f, t) =>
      `${plural('ru', n, { one: '# сообщение', few: '# сообщения', other: '# сообщений' })} его бота в ${w}, с ${f} по ${t}.`,
  },
  tr: {
    messages: (n, a) =>
      n === 1
        ? `${a} uygulamanın botunun bir mesajını kaldırdık`
        : `${a} uygulamanın botunun ${String(n)} mesajını kaldırdık`,
    pieces: {
      avatar: (a) => `${a} uygulamanın simgesini kaldırdık`,
      banner: (a) => `${a} uygulamanın botunun bannerını kaldırdık`,
      bio: (a) => `${a} uygulamanın botunun biyografisini kaldırdık`,
      display_name: (a) => `${a} uygulamanın adını sıfırladık`,
    },
    effects: 'Artık kimse göremiyor. Uygulaman ve botu her zamanki gibi çalışıyor.',
    effectsName:
      'Artık botunun kullanıcı adı, uygulamanın adı olarak da görünüyor. Uygulaman ve botu her zamanki gibi çalışıyor.',
    one: (w, d) => `Botunun ${d} tarihinde ${w} içinde yazdığı mesaj.`,
    many: (n, w, f, t) => `Botunun ${f} ile ${t} arasında ${w} içinde yazdığı ${String(n)} mesaj.`,
  },
};

// --- Dates, in UTC and saying so ---

function formatDate(locale: Language, date: Date, parts: 'date' | 'day' | 'month'): string {
  const options: Intl.DateTimeFormatOptions =
    parts === 'month'
      ? { month: 'long', year: 'numeric', timeZone: 'UTC' }
      : {
          day: 'numeric',
          month: 'long',
          year: 'numeric',
          timeZone: 'UTC',
          ...(parts === 'date' ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } : {}),
        };
  const text = new Intl.DateTimeFormat(locale, options).format(date);
  return parts === 'date' ? `${text} UTC` : text;
}

/** The months of a range: one, or "October – November 2026" when they differ. */
function monthRange(locale: Language, from: Date, to: Date): string {
  const a = formatDate(locale, from, 'month');
  const b = formatDate(locale, to, 'month');
  return a === b ? a : `${a} – ${b}`;
}

// --- The places of some messages ---

function list(locale: Language, items: readonly string[]): string {
  return new Intl.ListFormat(locale, { type: 'conjunction' }).format(items);
}

/**
 * `{where}`: "#general in Klang Club", "a direct message"; with several, the channels of a
 * server together and, beyond two places, "and N more places". `reduced` (protected): only
 * the server or "a direct message" / "a group", never the channel.
 */
function placesText(
  locale: Language,
  places: readonly DecisionPlace[],
  morePlaces: number,
  reduced: boolean,
): string {
  const t = T[locale].where;
  const entries: string[] = [];
  const servers = new Map<string, string[]>();
  for (const place of places) {
    if (place.type === 'server' && place.server !== undefined) {
      const channels = servers.get(place.server) ?? [];
      if (!servers.has(place.server)) {
        servers.set(place.server, channels);
        entries.push(`server:${place.server}`);
      }
      if (place.channel !== undefined && !channels.includes(`#${place.channel}`)) {
        channels.push(`#${place.channel}`);
      }
    } else {
      const key = place.type === 'group' ? 'group' : 'dm';
      if (!entries.includes(key)) entries.push(key);
    }
  }
  const named = entries.map((entry) => {
    if (entry === 'dm') return t.dm;
    if (entry === 'group') return t.group;
    const server = entry.slice('server:'.length);
    const channels = servers.get(server) ?? [];
    return reduced || channels.length === 0 ? server : t.inServer(list(locale, channels), server);
  });
  const shown = named.slice(0, 2);
  const rest = named.length - shown.length + morePlaces;
  return list(locale, rest > 0 ? [...shown, t.more(rest)] : shown);
}

// --- Composing ---

/** What the notice is composed from: the decision as stored, and the person's language. */
export interface NoticeInput {
  readonly id: string;
  readonly type: DecisionType;
  readonly reasonCode: ReasonCode;
  readonly treatment: DecisionTreatment;
  readonly source: DecisionSource;
  readonly automatedDetection: boolean;
  readonly facts: DecisionFacts | null;
  /** The team's note for the person (never shown in a restricted one). */
  readonly statement: string;
  readonly limits: readonly FeatureLimitKind[] | null;
  readonly expiresAt: Date | null;
  readonly createdAt: Date;
  readonly locale: string | null;
  /** A server's name, in a decision about a server (its suspension). */
  readonly serverName?: string | undefined;
  /** The address of the web, for the rule's link. */
  readonly webOrigin: string;
}

function isPiece(kind: string): kind is Piece {
  return kind === 'avatar' || kind === 'banner' || kind === 'bio' || kind === 'display_name';
}

/** The application a bot's content belongs to (U20), from the facts, or null. */
function applicationOf(facts: DecisionFacts | null): string | null {
  if (facts === null || facts.kind === 'application' || !('application' in facts)) return null;
  return facts.application ?? null;
}

/** The person's language for the notice: theirs if it's one of the ten, or English. */
export function noticeLocale(locale: string | null | undefined): Language {
  return locale != null && isLanguage(locale) ? locale : 'en';
}

function titleOf(t: Templates, app: ApplicationTemplates, input: NoticeInput): string {
  const facts = input.facts;
  switch (input.type) {
    case 'content_removal': {
      // A bot's content (U20): to its application's owner, naming it.
      const application = applicationOf(facts);
      if (application !== null && facts !== null) {
        if (facts.kind === 'messages') return app.messages(facts.count, application);
        if (isPiece(facts.kind)) return app.pieces[facts.kind](application);
      }
      if (facts === null || facts.kind === 'messages') return t.title.messages(facts?.count ?? 1);
      if (facts.kind === 'webhook_message')
        return t.title.webhook_message(facts.count, facts.webhook);
      if (facts.kind === 'guild_icon' || facts.kind === 'guild_banner') {
        return t.title[facts.kind](facts.server);
      }
      if (facts.kind === 'discovery_listing') return t.title.discovery_listing(facts.server);
      // An application's facts only go with its suspension; never stored with a removal.
      if (facts.kind === 'application') return t.title.application_suspension(facts.application);
      // Their profile in one server (Klang 0.0.28, P3), with its name.
      if (
        facts.server !== undefined &&
        (facts.kind === 'avatar' || facts.kind === 'banner' || facts.kind === 'bio')
      ) {
        return t.title[`server_${facts.kind}`](facts.server);
      }
      return t.title[facts.kind];
    }
    case 'guild_suspension':
      return t.title.guild_suspension(input.serverName ?? '');
    case 'application_suspension':
      return t.title.application_suspension(facts?.kind === 'application' ? facts.application : '');
    default:
      return t.title[input.type];
  }
}

function effectsOf(t: Templates, locale: Language, input: NoticeInput): string {
  const until = input.expiresAt === null ? '' : formatDate(locale, input.expiresAt, 'date');
  switch (input.type) {
    case 'warning':
      return t.effects.warning;
    case 'content_removal':
      if (applicationOf(input.facts) !== null) {
        const app = APPLICATION[locale];
        return input.facts?.kind === 'display_name' ? app.effectsName : app.effects;
      }
      if (input.facts?.kind === 'display_name') return t.effects.display_name;
      if (input.facts?.kind === 'discovery_listing') return t.effects.discovery_listing;
      return t.effects.content_removal;
    case 'feature_limit':
      return [
        t.effects.limitHead(until),
        ...(input.limits ?? []).map((limit) => `• ${t.effects.limits[limit]}`),
        t.effects.limitFoot,
      ].join('\n');
    case 'suspension':
      return t.effects.suspension(until);
    case 'ban':
      return t.effects.ban;
    case 'guild_suspension':
      return t.effects.guild_suspension;
    case 'application_suspension':
      return t.effects.application_suspension;
  }
}

function factsOf(t: Templates, locale: Language, input: NoticeInput): string | null {
  const facts = input.facts;
  if (facts === null || input.treatment === 'restricted') return null;
  // An application's suspension: the title already names it, and there's nothing else to tell.
  if (facts.kind === 'application') return null;
  if (facts.kind !== 'messages' && facts.kind !== 'webhook_message')
    return t.facts.piece(formatDate(locale, new Date(facts.at), 'day'));
  const first = new Date(facts.first);
  const last = new Date(facts.last);
  const extra = facts.morePlaces ?? 0;
  if (input.treatment === 'protected') {
    return t.facts.reduced(
      facts.count,
      placesText(locale, facts.places, extra, true),
      monthRange(locale, first, last),
    );
  }
  const where = placesText(locale, facts.places, extra, false);
  // A webhook's messages: who published them is the webhook, not the person told (docs/02).
  if (facts.kind === 'webhook_message') {
    if (facts.count === 1)
      return t.facts.webhookOne(facts.webhook, where, formatDate(locale, first, 'date'));
    return t.facts.webhookMany(
      facts.count,
      facts.webhook,
      where,
      formatDate(locale, first, 'day'),
      formatDate(locale, last, 'day'),
    );
  }
  const removing = input.type === 'content_removal';
  // A bot's messages (U20): who wrote them is its bot, not the person told.
  if (removing && facts.application !== undefined) {
    const app = APPLICATION[locale];
    if (facts.count === 1) return app.one(where, formatDate(locale, first, 'date'));
    return app.many(
      facts.count,
      where,
      formatDate(locale, first, 'day'),
      formatDate(locale, last, 'day'),
    );
  }
  if (removing && facts.count === 1) return t.facts.one(where, formatDate(locale, first, 'date'));
  const from = formatDate(locale, first, facts.count === 1 ? 'date' : 'day');
  const to = formatDate(locale, last, 'day');
  return removing
    ? t.facts.many(facts.count, where, from, to)
    : t.facts.basedOn(facts.count, where, from, to);
}

/**
 * The notice, composed in the person's language (docs/18): the title and the sections the
 * treatment leaves in. The rule's link is the only one, to the anchor of its rule in the terms.
 */
export function composeNotice(input: NoticeInput): DecisionNoticeContent {
  const locale = noticeLocale(input.locale);
  const t = T[locale];
  const entry = reasonEntry(input.reasonCode);
  const restricted = input.treatment === 'restricted';
  const terms = `${input.webOrigin.replace(/\/$/, '')}/legal/terms`;
  const sections: { key: NoticeSectionKey; text: string; url?: string }[] = [];

  sections.push({ key: 'effects', text: effectsOf(t, locale, input) });
  sections.push(
    restricted
      ? { key: 'rule', text: t.ruleRestricted, url: terms }
      : { key: 'rule', text: t.rule(t.rules[entry.rule]), url: `${terms}#${entry.rule}` },
  );
  const facts = factsOf(t, locale, input);
  if (facts !== null) sections.push({ key: 'facts', text: facts });
  if (!restricted && input.statement.trim() !== '') {
    sections.push({ key: 'statement', text: input.statement.trim() });
  }
  sections.push({
    key: 'process',
    text: input.automatedDetection
      ? joinSentences(locale, t.process[input.source], t.process.automated)
      : t.process[input.source],
  });
  sections.push({ key: 'appeal', text: t.appeal });
  sections.push({ key: 'redress', text: t.redress });
  sections.push({
    key: 'reference',
    text: t.reference(input.id, formatDate(locale, input.createdAt, 'date')),
  });
  return {
    version: 1,
    locale,
    title: titleOf(t, APPLICATION[locale], input),
    // A date that ends in a dot ("21 октября 2026 г.") doesn't take another one.
    sections: sections.map((section) => ({ ...section, text: section.text.replace(/\.\.$/, '.') })),
  };
}

/** Two sentences one after the other: with a space, except in Japanese. */
function joinSentences(locale: Language, first: string, second: string): string {
  return locale === 'ja' ? `${first}${second}` : `${first} ${second}`;
}

/**
 * Lifting a decision (revoked by hand or after an appeal): the only part added later, on top,
 * in the language the notice was given in (docs/18). A removal says what was removed doesn't
 * come back but can be posted again.
 */
export function withLifted(
  notice: DecisionNoticeContent,
  type: DecisionType,
  revokedAt: Date,
): DecisionNoticeContent {
  const locale = noticeLocale(notice.locale);
  const t = T[locale];
  const text =
    type === 'content_removal'
      ? joinSentences(locale, t.lifted(formatDate(locale, revokedAt, 'date')), t.liftedRemoval)
      : t.lifted(formatDate(locale, revokedAt, 'date'));
  return {
    ...notice,
    sections: [
      { key: 'lifted', text },
      ...notice.sections.filter((section) => section.key !== 'lifted'),
    ],
  };
}

/** The ten languages are all there (the type already forces it; this is for the tests). */
export const NOTICE_LANGUAGES: readonly Language[] = LANGUAGES.filter(
  (l) => l in T && l in APPLICATION,
);
