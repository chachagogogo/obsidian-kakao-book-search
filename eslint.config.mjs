// Obsidian 커뮤니티 플러그인 검사기와 같은 규칙으로 코드를 검사합니다.
// 실행: npm run lint
import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";

export default defineConfig([
	// 빌드 결과물(main.js)과 빌드 스크립트는 플러그인 소스가 아니므로 제외합니다.
	globalIgnores(["node_modules", "main.js", "esbuild.config.mjs"]),
	...obsidianmd.configs.recommended,
	{
		languageOptions: {
			parserOptions: {
				projectService: {
					allowDefaultProject: ["eslint.config.*"],
				},
			},
		},
	},
]);
