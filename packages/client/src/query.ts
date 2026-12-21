/**
 * The query cache the client writes messages into (`GatewayClient.attach`, messages.ts), for the
 * apps that don't import TanStack Query themselves: the phone (docs/19, M1-B). It's the same copy
 * the client resolves (`@tanstack/react-query`, its peer), so the cache the gateway fills and the
 * `QueryClientProvider` the screens read from can't be two different modules. The web imports
 * TanStack Query directly and doesn't use this.
 */
export { QueryClient, QueryClientProvider } from '@tanstack/react-query';
