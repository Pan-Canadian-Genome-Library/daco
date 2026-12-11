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

import { Flex, Typography } from 'antd';
import { useTranslation } from 'react-i18next';

import SectionWrapper from '@/components/layouts/SectionWrapper';
import SectionFooter from '@/components/pages/application/SectionFooter';
import SectionTitle from '@/components/pages/application/SectionTitle';
import TextList from '@/components/TextList';
import { ApplicationOutletContext } from '@/global/types';
import { useOutletContext } from 'react-router';

const { Text, Title } = Typography;

const Introduction = () => {
	const { t: translate } = useTranslation();
	const { isEditMode } = useOutletContext<ApplicationOutletContext>();

	const qualifyData = [
		translate('intro-section.who-can-apply.qualifyPoint1'),
		translate('intro-section.who-can-apply.qualifyPoint2'),
		translate('intro-section.who-can-apply.qualifyPoint3'),
		translate('intro-section.who-can-apply.qualifyPoint4'),
	];

	const accessData = [
		translate('intro-section.how-it-works.accessPoint1'),
		translate('intro-section.how-it-works.accessPoint2'),
		translate('intro-section.how-it-works.accessPoint3'),
		translate('intro-section.how-it-works.accessPoint4'),
		translate('intro-section.how-it-works.accessPoint5'),
	];

	return (
		<SectionWrapper>
			<>
				<SectionTitle title={translate('intro-section.title')} showDivider={false}>
					<Flex vertical>
						<Text>{translate('intro-section.description')}</Text>
					</Flex>
					<Flex vertical>
						<Title level={4}>{translate('intro-section.who-can-apply.title')}</Title>
						<Text>{translate('intro-section.who-can-apply.description')}</Text>
						<TextList data={qualifyData} isNumbered />
					</Flex>
					<Flex vertical>
						<Title level={4}>{translate('intro-section.how-it-works.title')}</Title>
						<Text>{translate('intro-section.how-it-works.description')}</Text>
						<TextList data={accessData} isNumbered />
					</Flex>
				</SectionTitle>

				<SectionFooter currentRoute="intro" isEditMode={isEditMode} />
			</>
		</SectionWrapper>
	);
};

export default Introduction;
