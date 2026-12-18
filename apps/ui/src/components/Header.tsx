/*
 * Copyright (c) 2026 The Ontario Institute for Cancer Research. All rights reserved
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

import '@repo/ui/header/styles.css';

import { Header, HeaderUserMenu, HeaderUserMenuItem } from '@repo/ui';
import { Button, ButtonProps, ConfigProvider, Image, theme, Typography } from 'antd';
import React, { useState, type PropsWithChildren } from 'react';
import { useTranslation } from 'react-i18next';

import { API_PATH_LOGIN, API_PATH_LOGOUT } from '@/api/paths';
import PCGL_FR from '@/assets/pcgl-logo-full-fr.png';
import PCGL from '@/assets/pcgl-logo-full.png';
import { useMinWidth } from '@/global/hooks/useMinWidth';
import { pcglHeaderTheme } from '@/providers/ThemeProvider';
import { useUserContext } from '@/providers/UserProvider';

import useLogout from '@/api/mutations/useLogout';
import {
	clearLangSessionInformation,
	getLangSessionInformation,
	setLangSessionInformation,
	SupportedLangs,
} from '@/global/localStorage';
import ApplyForAccessModal from './modals/ApplyForAccessModal';

const { useToken } = theme;
const { Link } = Typography;

interface MenuItem {
	name: string;
}

interface MenuButton extends PropsWithChildren<MenuItem> {
	buttonProps: ButtonProps;
	onClickAction?: VoidFunction;
}

interface MenuLink extends MenuItem {
	href: string;
	target?: '_self' | '_blank' | '_parent' | '_top';
}

const linkStyle: React.CSSProperties = {
	minWidth: 100,
	textAlign: 'center',
};

const HeaderComponent = () => {
	const { t: translate, i18n } = useTranslation();
	const minWidth = useMinWidth();
	const { token } = useToken();
	const { isLoggedIn, user } = useUserContext();
	const [applyForAccessOpen, setApplyForAccessOpen] = useState(false);
	const { lang } = getLangSessionInformation();
	const { logout } = useLogout();

	const isResponsiveMode = minWidth <= token.screenXL;

	const actionsShown = (): (MenuLink | MenuButton)[] => {
		if (isLoggedIn && user) {
			if (user.dacChair.length > 0 || user.dacMember.length > 0) {
				const adminButton: MenuLink = {
					name: translate('links.admin'),
					href: '/admin',
					target: '_self',
				};
				const manageButton: MenuLink = {
					name: translate('links.manageApplications'),
					href: '/manage/applications',
					target: '_self',
				};
				return user.dacoAdmin ? [adminButton, manageButton] : [manageButton];
			} else if (user.dacoAdmin) {
				return [
					{
						name: translate('links.admin'),
						href: '/admin',
						target: '_self',
					},
				];
			} else {
				return [
					{
						name: translate('links.myApplications'),
						href: '/dashboard',
						target: '_self',
					},
				];
			}
		}
		const registerButton: MenuButton = {
			name: translate('links.register'),
			buttonProps: {
				style: {
					fontWeight: 'normal',
					fontSize: token.fontSizeLG,
					justifyContent: isResponsiveMode ? 'start' : 'center',
					padding: isResponsiveMode ? '0 0' : '1rem',
				},
				variant: 'text',
				type: 'text',
			},
			onClickAction: () => setApplyForAccessOpen(true),
		};

		return [registerButton];
	};

	const displayMenuNavItems = (): (JSX.Element | null)[] => {
		const menuItems = [
			{
				name: translate('links.policies'),
				href: '#',
				position: 'left',
			},
			{
				name: translate('links.helpGuides'),
				href: '#',
				position: 'left',
			},
			{
				name: translate('links.controlledDataUsers'),
				href: '#',
				position: 'left',
			},
		];

		return menuItems.map((menuItem, key) => {
			return (
				<Link
					key={`menuItem-${key}`}
					style={linkStyle}
					href={menuItem.href ?? '#'}
					onKeyDown={handleLinkKeyDown(menuItem.href)}
					role="menuitem"
				>
					{menuItem.name}
				</Link>
			);
		});
	};

	const handleLinkKeyDown = (href: string) => (e: React.KeyboardEvent) => {
		if (e.key === 'Enter' || e.key === ' ') {
			window.location.href = href;
		}
	};

	const MenuActionItem = ({ item, isResponsiveMode }: { item: MenuButton | MenuLink; isResponsiveMode: boolean }) => {
		if ('buttonProps' in item) {
			return (
				<Button
					{...item.buttonProps}
					key={item.name}
					role="menuitem"
					style={{ width: isResponsiveMode ? '100%' : 'auto', ...item.buttonProps?.style }}
					onClick={item.onClickAction}
				>
					{item.name}
				</Button>
			);
		}
		return (
			<Link key={item.name} style={linkStyle} href={item.href} onKeyDown={handleLinkKeyDown(item.href)} role="menuitem">
				{item.name}
			</Link>
		);
	};

	return (
		<ConfigProvider theme={pcglHeaderTheme}>
			<Header
				logo={
					<Link href="/" role="menuitem">
						<Image
							width={200}
							src={lang === 'fr' ? PCGL_FR : PCGL}
							preview={false}
							alt="PCGL DACO Home"
							role="presentation"
						/>
					</Link>
				}
				nav={displayMenuNavItems()}
				actions={actionsShown().map((item) => {
					return MenuActionItem({ item, isResponsiveMode });
				})}
				language={
					<Button
						role="menuitem"
						style={{
							width: 'auto',
						}}
						type="default"
						color="default"
						variant="outlined"
						onClick={() => {
							if (lang === SupportedLangs.FRENCH) {
								clearLangSessionInformation();
								i18n.changeLanguage(SupportedLangs.ENGLISH);
							} else {
								setLangSessionInformation({ lang: SupportedLangs.FRENCH });
								i18n.changeLanguage(SupportedLangs.FRENCH);
							}
						}}
					>
						{translate('button.languageToggle')}
					</Button>
				}
				account={
					<>
						{isLoggedIn ? (
							<HeaderUserMenu name={user?.givenName ?? ''} email={user?.emails[0]?.address}>
								<HeaderUserMenuItem href={API_PATH_LOGOUT} onClick={() => logout()}>
									Logout
								</HeaderUserMenuItem>
							</HeaderUserMenu>
						) : (
							<Button
								role="menuitem"
								style={linkStyle}
								type="default"
								color="primary"
								variant="solid"
								href={API_PATH_LOGIN}
								onKeyDown={handleLinkKeyDown(API_PATH_LOGIN)}
							>
								{translate(`button.login`)}
							</Button>
						)}
					</>
				}
				translator={translate}
			/>
			<ApplyForAccessModal openModal={applyForAccessOpen} setOpenModal={setApplyForAccessOpen} />
		</ConfigProvider>
	);
};

export default HeaderComponent;
