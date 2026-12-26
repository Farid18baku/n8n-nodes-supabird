import type {
	IAuthenticateGeneric,
	ICredentialTestRequest,
	ICredentialType,
	INodeProperties,
} from 'n8n-workflow';

export class SupaBirdApi implements ICredentialType {
	name = 'supaBirdApi';

	displayName = 'SupaBird API';

	documentationUrl = 'https://api.supabird.io/v1/docs';

	icon = 'file:../nodes/SupaBird/supabird.svg' as const;

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			required: true,
			default: '',
			description:
				'Create a key in SupaBird: Profile → API & Apps (https://x.supabird.io/dashboard?tab=account&view=api). Needs a paid SupaBird account (free trial).',
		},
	];

	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			headers: {
				Authorization: '=Bearer {{$credentials.apiKey}}',
			},
		},
	};

	test: ICredentialTestRequest = {
		request: {
			baseURL: 'https://api.supabird.io/v1',
			url: '/me',
			method: 'GET',
		},
	};
}
