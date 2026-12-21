import { useGatewayStore } from '@klang/client/gateway-store';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';

import { gateway } from './gateway.js';
import { currentUserKey, settingsKey } from './session.js';

/**
 * Opens and closes the connection depending on whether there's a session, and pours into the
 * query cache what arrives through the gateway.
 *
 * That way the screens don't find out a WebSocket exists: they read from where they read and
 * repaint by themselves when something changes on the server.
 */
export function useGatewayConnection(enabled: boolean): void {
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!enabled) {
      gateway.disconnect();
      useGatewayStore.getState().reset();
      return;
    }

    gateway.attach(queryClient);
    gateway.connect();

    const unsubscribe = useGatewayStore.subscribe((state, previous) => {
      if (state.user && state.user !== previous.user) {
        queryClient.setQueryData(currentUserKey, state.user);
      }
      if (state.settings && state.settings !== previous.settings) {
        queryClient.setQueryData(settingsKey, state.settings);
      }
    });

    return () => {
      unsubscribe();
      gateway.disconnect();
    };
  }, [enabled, queryClient]);
}
