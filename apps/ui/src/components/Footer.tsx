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

import PCGL_FOOTER from '@/assets/pcgl-logo-footer.png';
import { pcglColours } from '@/providers/ThemeProvider';
import { FooterContainer, FooterNavItems } from '@repo/ui';
import { Image, Typography } from 'antd';
import { useTranslation } from 'react-i18next';

const { Link } = Typography;

const FooterComponent = () => {
	const { t: translate } = useTranslation();
	const pcglLinks: FooterNavItems[] = [
		{
			title: 'support',
			items: [
				{ label: 'contact', href: `mailto:${import.meta.env.VITE_HELP_DESK_EMAIL}` },
				{ label: 'helpGuides', href: '' },
				{ label: 'controlledDataUsers', href: '' },
			],
		},
		{
			title: 'pcgl',
			items: [
				{ label: 'pcglWebsite', href: '' },
				{ label: 'dataPlatform', href: '' },
			],
		},
		{
			title: 'legal',
			items: [
				{ label: 'policies', href: '' },
				{ label: 'privacy', href: '' },
				{ label: 'termsConditions', href: '' },
				{ label: 'publicationPolicy', href: '' },
			],
		},
	];
	return (
		<FooterContainer
			translator={translate}
			brand={pcglColours.secondary}
			footerItems={pcglLinks}
			PortalBand={
				<Link target="_blank">
					<Image width={200} src={PCGL_FOOTER} preview={false} alt={translate('global.PCGL')} />
				</Link>
			}
		/>
	);
};

export default FooterComponent;
