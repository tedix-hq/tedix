export const insertFixtureProfile = `INSERT INTO runtime_profiles (id,name,slug,scope,status,published_at,config)
					VALUES ('fixture-runtime','Fixture','fixture-runtime','system','draft',now(),'{}')`;
export const profileFixture =
	insertFixtureProfile +
	";\n" +
	`ALTER TABLE tedis ALTER COLUMN runtime_profile_id SET DEFAULT 'fixture-runtime'`;
