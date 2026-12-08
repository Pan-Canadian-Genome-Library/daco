/*
 * Copyright (c) 2025 The Ontario Institute for Cancer Research. All rights reserved
 *
 * This program and the accompanying materials are made available under the terms of
 * the GNU Affero General Public License v3.0. You should have received a copy of the
 * GNU Affero General Public License along with this program.
 *  If not, see <http://www.gnu.org/licenses/>.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY
 * EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES
 * OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT
 * SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT,
 * INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED
 * TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS;
 * OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER
 * IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN
 * ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */

/* eslint-disable react-refresh/only-export-components */

import { useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useRef, type PropsWithChildren } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';

import { SessionUser } from '@pcgl-daco/validation';

import useRefreshUser from '@/api/mutations/useRefreshUser';
import useGetUser from '@/api/queries/useGetUser';
import { onSessionExpired } from '@/global/sessionExpiry';
import { useNotificationContext } from '@/providers/context/notification/NotificationContext';

const DEFAULT_SESSION_KEEPALIVE_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Minimum time between two session refreshes triggered by user activity. On each refresh the server renews the user's
 * tokens, which expire after 30 minutes, and reloads their access from AuthZ. Must stay well below 30 minutes.
 *
 * Set with `VITE_SESSION_KEEPALIVE_INTERVAL_MS`. In a production build an unset variable is left as its placeholder
 * name (see `docker/replace-env-script.sh`), so anything that is not a positive integer uses the default.
 */
const SESSION_KEEPALIVE_INTERVAL_MS = (() => {
	const configured = Number(import.meta.env.VITE_SESSION_KEEPALIVE_INTERVAL_MS);
	return Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_SESSION_KEEPALIVE_INTERVAL_MS;
})();

/**
 * Event that counts as the user being active: a click, the kind of action that usually leads to a request to the
 * server. It also covers buttons activated with the keyboard (Enter or Space) and forms submitted with Enter, since
 * the browser sends a click for those. Reading, scrolling or typing alone does not count.
 */
const USER_ACTIVITY_EVENT = 'click';

type UserState = {
	isLoading: boolean;
	isLoggedIn: boolean;
	refresh: () => void;
	user?: SessionUser;
};

const UserContext = createContext<UserState>({
	isLoading: true,
	isLoggedIn: false,
	refresh: () => {},
});

export function UserProvider({ children }: PropsWithChildren) {
	const { data, isLoading, refetch } = useGetUser();
	const { mutate: refreshUser } = useRefreshUser();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const { openNotification } = useNotificationContext();
	const { t: translate } = useTranslation();

	const isLoggedIn = !isLoading && !!data?.user;

	// Whether a user was logged in since the page loaded: only their session can expire. The cached user is not enough
	// to tell: when the session has expired, reloading the user (e.g. on window focus) can clear it before the 401
	// from the session refresh arrives.
	const wasLoggedInRef = useRef(false);
	useEffect(() => {
		if (isLoggedIn) {
			wasLoggedInRef.current = true;
		}
	}, [isLoggedIn]);

	// Keep the session alive while the user is active, and their access up to date: dac_authorizations and group
	// memberships change after login (e.g. when an application is approved or revoked).
	// - When the app opens and each time the window regains focus.
	// - On each click, at most once every SESSION_KEEPALIVE_INTERVAL_MS.
	// Nothing is refreshed while the user is inactive, so their tokens expire after 30 minutes of inactivity. The first
	// activity afterwards refreshes right away: the server answers 401 and the user is told their session has expired,
	// before they can act with expired tokens.
	useEffect(() => {
		if (!isLoggedIn) {
			return;
		}

		let lastRefreshAt = Date.now();
		const refresh = () => {
			lastRefreshAt = Date.now();
			refreshUser();
		};
		const onActivity = () => {
			if (Date.now() - lastRefreshAt >= SESSION_KEEPALIVE_INTERVAL_MS) {
				refresh();
			}
		};

		refresh();
		window.addEventListener('focus', refresh);
		// Capture, so clicks on elements that stop propagation are seen too
		const listenerOptions = { capture: true, passive: true };
		window.addEventListener(USER_ACTIVITY_EVENT, onActivity, listenerOptions);

		return () => {
			window.removeEventListener('focus', refresh);
			window.removeEventListener(USER_ACTIVITY_EVENT, onActivity, listenerOptions);
		};
	}, [isLoggedIn, refreshUser]);

	// The server answers 401 once the session has expired: log the user out here too, tell them why and send them home.
	useEffect(
		() =>
			onSessionExpired(() => {
				// Only a session the UI believes is logged in can expire. Several requests can fail at once, so this runs once.
				if (!wasLoggedInRef.current) {
					return;
				}
				wasLoggedInRef.current = false;

				queryClient.setQueryData(['user'], { user: undefined });
				// Drop all the data loaded for the user who is no longer logged in
				queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== 'user' });

				openNotification({
					type: 'warning',
					message: translate('global.login.sessionExpired.title'),
					description: translate('global.login.sessionExpired.description'),
				});
				navigate('/', { replace: true });
			}),
		[queryClient, navigate, openNotification, translate],
	);

	const refresh = () => {
		refetch();
	};

	const initialUserState: UserState = {
		user: data?.user,
		isLoading,
		refresh,
		isLoggedIn,
	};

	return <UserContext.Provider value={initialUserState}>{children}</UserContext.Provider>;
}

export function useUserContext() {
	const context = useContext(UserContext);
	if (context === undefined) {
		throw new Error('useUserContext must be used within a UserProvider');
	}
	return context;
}
