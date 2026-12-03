// This language's namespaces, in a single chunk (i18n/index.ts). One line per namespace.
import auth from './auth.json';
import billing from './billing.json';
import bots from './bots.json';
import common from './common.json';
import decisions from './decisions.json';
import errors from './errors.json';
import games from './games.json';
import reports from './reports.json';
import servers from './servers.json';
import users from './users.json';

export default {
  common,
  auth,
  errors,
  reports,
  users,
  servers,
  billing,
  games,
  decisions,
  bots,
};
