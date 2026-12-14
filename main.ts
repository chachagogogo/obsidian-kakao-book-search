import {
	App,
	Plugin,
	PluginSettingTab,
	Setting,
	SettingDefinitionItem,
	SuggestModal,
	Notice,
	requestUrl,
	TFile,
	TFolder,
	normalizePath,
	debounce,
} from "obsidian";

/* ------------------------------------------------------------------ */
/* 카카오 책 검색 API가 반환하는 데이터의 모양(타입)을 정의합니다.      */
/* API 문서의 Document 항목과 1:1로 대응됩니다.                        */
/* ------------------------------------------------------------------ */
interface KakaoBookDocument {
	title: string;
	contents: string;
	url: string;
	isbn: string;
	datetime: string;
	authors: string[];
	publisher: string;
	translators: string[];
	price: number;
	sale_price: number;
	thumbnail: string;
	status: string;
}

interface KakaoBookSearchResponse {
	meta: {
		total_count: number;
		pageable_count: number;
		is_end: boolean;
	};
	documents: KakaoBookDocument[];
}

/* ------------------------------------------------------------------ */
/* 플러그인 설정값의 모양과 기본값입니다.                               */
/* 설정 탭에서 사용자가 바꾸면 이 객체가 디스크(data.json)에 저장됩니다. */
/* ------------------------------------------------------------------ */
interface KakaoBookSearchSettings {
	apiKey: string;
	newFileLocation: string;
	newFileNameFormat: string;
	useCustomTemplate: boolean;
	customTemplateText: string;
	autoOpenNewNote: boolean;
	showCoverImagesInSearch: boolean;
}

/* 커스텀 템플릿을 켜지 않았을 때 사용되는 기본 템플릿입니다.
   설정 화면의 "커스텀 템플릿 내용" 텍스트박스에도 이 내용이
   기본값으로 미리 채워집니다. */
const DEFAULT_TEMPLATE = [
	"---",
	"title: {{title}}",
	"authors: {{authors}}",
	"translators: {{translators}}",
	"publisher: {{publisher}}",
	"isbn: {{isbn}}",
	"cover: {{thumbnail}}",
	"status: {{status}}",
	"url: {{url}}",
	"date: {{date}}",
	"---",
	"",
	"{{contents}}",
	"",
].join("\n");

const DEFAULT_SETTINGS: KakaoBookSearchSettings = {
	apiKey: "",
	newFileLocation: "",
	newFileNameFormat: "{{title}}",
	useCustomTemplate: false,
	customTemplateText: DEFAULT_TEMPLATE,
	autoOpenNewNote: true,
	showCoverImagesInSearch: true,
};

/* 현재 시각을 "YYYY/MM/DD(요일) HH:mm" 형식으로 돌려줍니다. (예: 2026/08/05(Wed) 14:32) */
function formatNow(): string {
	const d = new Date();
	const pad = (n: number) => String(n).padStart(2, "0");
	const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
	return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}(${
		days[d.getDay()]
	}) ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/* 현재 날짜를 "YYYY-MM-DD" 형식으로 돌려줍니다. 옵시디언의 Date 타입
   프로퍼티가 인식하는 형식이 바로 이 형식이라, {{now}}와 별도로 둡니다. */
function formatNowDate(): string {
	const d = new Date();
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/* 파일 이름이나 템플릿에 쓸 수 있는 치환 변수와 실제 값을 매핑합니다. */
function buildReplacements(book: KakaoBookDocument): Record<string, string> {
	const isbn = book.isbn?.split(" ").pop() ?? book.isbn ?? "";
	const dateOnly = book.datetime ? book.datetime.slice(0, 10) : "";
	const yearOnly = book.datetime ? book.datetime.slice(0, 4) : "";
	const authorsJoined = (book.authors ?? []).join(", ");
	return {
		"{{title}}": book.title ?? "",
		"{{authors}}": authorsJoined,
		"{{author}}": authorsJoined,
		"{{translators}}": (book.translators ?? []).join(", "),
		"{{publisher}}": book.publisher ?? "",
		"{{isbn}}": isbn,
		"{{price}}": String(book.price ?? ""),
		"{{sale_price}}": String(book.sale_price ?? ""),
		"{{status}}": book.status ?? "",
		"{{thumbnail}}": book.thumbnail ?? "",
		"{{coverUrl}}": book.thumbnail ?? "",
		"{{url}}": book.url ?? "",
		"{{link}}": book.url ?? "",
		"{{contents}}": (book.contents ?? "").replace(/\n/g, " "),
		"{{date}}": dateOnly,
		"{{publishDate}}": dateOnly,
		"{{year}}": yearOnly,
		"{{now}}": formatNow(),
		"{{now_date}}": formatNowDate(),
	};
}

function applyReplacements(template: string, book: KakaoBookDocument): string {
	const map = buildReplacements(book);
	let result = template;
	for (const [key, value] of Object.entries(map)) {
		result = result.split(key).join(value);
	}
	return result;
}

/* 윈도우/맥/리눅스 파일 시스템에서 쓸 수 없는 문자를 파일명에서 제거합니다. */
function sanitizeFileName(name: string): string {
	return name.replace(/[\\/:*?"<>|]/g, "").trim();
}

export default class KakaoBookSearchPlugin extends Plugin {
	settings: KakaoBookSearchSettings;

	async onload() {
		await this.loadSettings();

		this.addRibbonIcon("library-big", "카카오 책 검색", () => {
			new BookSearchModal(this.app, this).open();
		});

		this.addCommand({
			id: "search-books",
			name: "책 검색해서 노트 만들기",
			callback: () => {
				new BookSearchModal(this.app, this).open();
			},
		});

		this.addSettingTab(new KakaoBookSearchSettingTab(this.app, this));
	}

	async loadSettings() {
		this.settings = Object.assign(
			{},
			DEFAULT_SETTINGS,
			(await this.loadData()) as Partial<KakaoBookSearchSettings>
		);
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	/**
	 * 카카오 책 검색 API에 실제로 요청을 보내는 가장 안쪽 로직입니다.
	 * 검색창(searchBooks)과 설정의 "연결 테스트" 버튼(testApiKey)이
	 * 이 메서드를 공통으로 사용합니다.
	 *
	 * 브라우저의 fetch() 대신 옵시디언이 제공하는 requestUrl()을 씁니다.
	 * requestUrl()은 CORS(다른 출처 요청 차단) 문제를 우회할 수 있어서
	 * 옵시디언 플러그인에서 외부 API를 부를 때 권장되는 방법입니다.
	 */
	private async callKakaoApi(query: string): Promise<{
		ok: boolean;
		status: number;
		documents: KakaoBookDocument[];
		errorMsg?: string;
	}> {
		// 이전에 "KakaoAK "가 포함되거나 공백이 섞인 채로 저장된 값이 남아있을 수
		// 있으므로 요청 직전에도 한 번 더 안전하게 정리합니다.
		const cleanKey = this.settings.apiKey
			.replace(/\s+/g, "")
			.replace(/^KakaoAK/i, "");

		// throw: false 로 두면 401/403 같은 에러 응답에서도 예외를 던지지 않고
		// response.status / response.json 으로 실제 에러 내용(code, msg)을
		// 직접 확인할 수 있습니다. (throw: true(기본값)이면 상태 코드와
		// 상관없이 예외만 던지고 응답 본문은 버려집니다.)
		const response = await requestUrl({
			url: `https://dapi.kakao.com/v3/search/book?query=${encodeURIComponent(
				query
			)}&size=30`,
			method: "GET",
			headers: {
				Authorization: `KakaoAK ${cleanKey}`,
			},
			throw: false,
		});

		if (response.status !== 200) {
			let apiMsg = "";
			try {
				const body = response.json as { code?: number; msg?: string };
				if (body?.msg) apiMsg = body.msg;
			} catch {
				// 본문이 JSON이 아니면 무시하고 상태 코드만 사용
			}
			console.error(
				`Kakao Book Search API 오류 (status ${response.status}):`,
				apiMsg || response.text
			);
			return { ok: false, status: response.status, documents: [], errorMsg: apiMsg };
		}

		const data = response.json as KakaoBookSearchResponse;
		return { ok: true, status: response.status, documents: data.documents ?? [] };
	}

	async searchBooks(query: string): Promise<KakaoBookDocument[]> {
		if (!this.settings.apiKey) {
			new Notice("설정에서 카카오 REST API 키를 먼저 입력해주세요.");
			return [];
		}
		if (!query.trim()) return [];

		try {
			const result = await this.callKakaoApi(query);
			if (!result.ok) {
				new Notice(
					result.errorMsg
						? `책 검색 실패 (${result.status}): ${result.errorMsg}`
						: `책 검색 실패: 서버가 ${result.status} 상태를 반환했습니다.`
				);
				return [];
			}
			return result.documents;
		} catch (error) {
			console.error("Kakao Book Search 요청 실패:", error);
			new Notice("책 검색에 실패했습니다. 네트워크 상태를 확인해주세요.");
			return [];
		}
	}

	/**
	 * 설정 화면의 "연결 테스트" 버튼에서 호출됩니다.
	 * 실제 검색 흐름과 똑같은 경로로 "테스트"라는 단어를 검색해보고,
	 * 성공/실패 여부와 그 이유를 Notice로 바로 보여줍니다.
	 */
	async testApiKey(): Promise<void> {
		if (!this.settings.apiKey) {
			new Notice("먼저 REST API 키를 입력해주세요.");
			return;
		}

		new Notice("카카오 API에 테스트 요청을 보내는 중...");

		try {
			const result = await this.callKakaoApi("테스트");
			if (result.ok) {
				new Notice("✅ 연결 성공!");
			} else {
				new Notice(
					result.errorMsg
						? `❌ 연결 실패 (${result.status}): ${result.errorMsg}`
						: `❌ 연결 실패: 서버가 ${result.status} 상태를 반환했습니다.`
				);
			}
		} catch (error) {
			console.error("Kakao Book Search 연결 테스트 실패:", error);
			new Notice("❌ 연결 실패: 네트워크 상태를 확인해주세요.");
		}
	}

	/**
	 * 선택된 책 정보로 새 노트를 만듭니다.
	 * 1) "커스텀 템플릿 사용"이 켜져 있으면 설정에 저장된 커스텀 템플릿 텍스트를 사용합니다.
	 * 2) 꺼져 있으면 플러그인 내장 기본 템플릿(DEFAULT_TEMPLATE)을 사용합니다.
	 * 3) "새 파일 위치" 폴더가 없으면 만들고, 그 안에 노트를 생성합니다.
	 */
	async createNoteForBook(book: KakaoBookDocument) {
		const templateContent =
			this.settings.useCustomTemplate && this.settings.customTemplateText.trim()
				? this.settings.customTemplateText
				: DEFAULT_TEMPLATE;

		const noteContent = applyReplacements(templateContent, book);

		const rawFileName =
			applyReplacements(this.settings.newFileNameFormat || "{{title}}", book) ||
			book.title;
		const fileName = sanitizeFileName(rawFileName) || "Untitled Book";

		const folderPath = normalizePath(this.settings.newFileLocation || "");
		if (folderPath) {
			const existingFolder = this.app.vault.getAbstractFileByPath(folderPath);
			if (!existingFolder) {
				await this.app.vault.createFolder(folderPath);
			} else if (!(existingFolder instanceof TFolder)) {
				new Notice(`"${folderPath}"는 폴더가 아닙니다. Vault 루트에 노트를 생성합니다.`);
			}
		}

		const fullPath = normalizePath(
			folderPath ? `${folderPath}/${fileName}.md` : `${fileName}.md`
		);

		// 이미 같은 이름의 노트가 있으면 새로 만들지 않고 그 노트를 엽니다.
		const existing = this.app.vault.getAbstractFileByPath(fullPath);
		let file: TFile;
		if (existing instanceof TFile) {
			new Notice(`이미 존재하는 노트를 엽니다: ${fullPath}`);
			file = existing;
		} else {
			file = await this.app.vault.create(fullPath, noteContent);
			new Notice(`노트를 생성했습니다: ${fullPath}`);
		}

		if (this.settings.autoOpenNewNote) {
			await this.app.workspace.getLeaf(false).openFile(file);
		}
	}
}

/* ------------------------------------------------------------------ */
/* 검색 모달                                                            */
/* 옵시디언이 기본 제공하는 SuggestModal을 상속받으면                   */
/* - 위/아래 화살표로 목록 이동                                         */
/* - Enter로 선택                                                       */
/* - 상단 검색창                                                         */
/* 을 직접 만들 필요 없이 그대로 사용할 수 있습니다.                     */
/* getSuggestions()가 Promise를 반환하도록 하면 API 호출 같은 비동기     */
/* 작업도 자연스럽게 처리됩니다.                                        */
/* ------------------------------------------------------------------ */
class BookSearchModal extends SuggestModal<KakaoBookDocument> {
	plugin: KakaoBookSearchPlugin;
	private debouncedSearch: (
		query: string,
		cb: (results: KakaoBookDocument[]) => void
	) => void;

	constructor(app: App, plugin: KakaoBookSearchPlugin) {
		super(app);
		this.plugin = plugin;
		this.setPlaceholder("책 제목, 저자, ISBN 등으로 검색...");

		// 매 키 입력마다 API를 부르면 낭비이자 요청 제한에 걸릴 수 있으므로
		// 300ms 동안 추가 입력이 없을 때만 실제 검색을 실행합니다(디바운스).
		this.debouncedSearch = debounce(
			async (query: string, cb: (results: KakaoBookDocument[]) => void) => {
				const results = await this.plugin.searchBooks(query);
				cb(results);
			},
			300,
			true
		);
	}

	getSuggestions(query: string): Promise<KakaoBookDocument[]> {
		if (!query.trim()) return Promise.resolve([]);
		return new Promise((resolve) => {
			this.debouncedSearch(query, resolve);
		});
	}

	renderSuggestion(book: KakaoBookDocument, el: HTMLElement) {
		el.addClass("kakao-book-search-suggestion");

		if (this.plugin.settings.showCoverImagesInSearch && book.thumbnail) {
			const img = el.createEl("img", { cls: "kakao-book-search-cover" });
			img.src = book.thumbnail;
		} else {
			el.createDiv({ cls: "kakao-book-search-cover kakao-book-search-cover-empty" });
		}

		const info = el.createDiv({ cls: "kakao-book-search-info" });
		info.createDiv({ cls: "kakao-book-search-title", text: book.title });

		const metaParts: string[] = [];
		if (book.authors?.length) metaParts.push(book.authors.join(", "));
		if (book.translators?.length) metaParts.push(`역: ${book.translators.join(", ")}`);
		if (book.publisher) metaParts.push(book.publisher);

		info.createDiv({
			cls: "kakao-book-search-meta",
			text: metaParts.join(" · "),
		});
	}

	onChooseSuggestion(book: KakaoBookDocument) {
		// createNoteForBook은 비동기(Promise)지만, SuggestModal의 이 메서드는
		// Promise를 기다리지 않는 구조라 void로 "의도적으로 기다리지 않음"을 표시합니다.
		void this.plugin.createNoteForBook(book);
	}
}

/* ------------------------------------------------------------------ */
/* 설정 탭                                                              */
/* ------------------------------------------------------------------ */

/* 설정 화면 설명문(링크·굵은 글씨·여러 줄)을 만드는 함수들입니다.
   새 방식(getSettingDefinitions)과 옛 방식(display) 양쪽에서 같이 씁니다. */
function buildApiKeyDesc(): DocumentFragment {
	const frag = createFragment();
	const line1 = frag.createDiv();
	line1.appendText("카카오 ");
	line1.createEl("a", {
		text: "디벨로퍼스(developers.kakao.com)",
		href: "https://developers.kakao.com",
	});
	line1.appendText(' 앱의 "요약 정보" 화면에 있는 REST API 키를 입력하세요.');

	const line2 = frag.createDiv();
	line2.createEl("b", { text: '⚠️ 앞에 "KakaoAK"라는 글자는 붙이지 마세요.' });
	line2.appendText(" 키 값(영문/숫자 32자리)만 그대로 붙여넣으세요.");

	frag.createDiv({ text: "예시: 0228080a4c60fa527c0680e9b0a1241a" });
	return frag;
}

function buildTemplateDesc(): DocumentFragment {
	const frag = createFragment();
	frag.createDiv({
		text: "켜면 아래 텍스트박스에 입력한 커스텀 템플릿을 사용하고, 끄면 기본 템플릿을 사용합니다.",
	});
	frag.createDiv({
		text: "사용 가능한 변수: {{title}} {{authors}}/{{author}} {{translators}} {{publisher}} {{isbn}} {{price}} {{sale_price}} {{status}} {{thumbnail}}/{{coverUrl}} {{url}}/{{link}} {{contents}} {{date}}/{{publishDate}} {{year}} {{now}} {{now_date}}",
	});
	frag.createDiv({ text: "기본 템플릿 예시:" });
	frag.createEl("pre", {
		cls: "kakao-book-search-template-example",
		text: DEFAULT_TEMPLATE,
	});
	return frag;
}

const TEST_DESC =
	"입력한 API 키로 실제 카카오 서버에 테스트 검색 요청을 보내 정상 작동하는지 확인합니다.";
const FOLDER_DESC =
	"생성된 책 노트가 저장될 폴더 경로입니다. 비워두면 Vault 최상위에 생성됩니다. 예: Books";
const FILENAME_DESC =
	"생성될 노트의 파일명 형식입니다. 사용 가능한 변수: {{title}} {{authors}} {{translators}} {{publisher}} {{isbn}} {{date}}";
const CUSTOM_TEMPLATE_DESC =
	"위 토글이 켜져 있을 때 실제로 사용되는 템플릿입니다. 기본 템플릿을 그대로 복사해서 자유롭게 고쳐 쓰세요.";

/* 사용자가 입력한 API 키에서 공백(앞뒤/중간)과, 실수로 같이 붙여넣었을 수
   있는 "KakaoAK" 접두어를 제거합니다. */
function cleanApiKey(value: string): string {
	return value.replace(/\s+/g, "").replace(/^KakaoAK/i, "");
}

class KakaoBookSearchSettingTab extends PluginSettingTab {
	plugin: KakaoBookSearchPlugin;

	constructor(app: App, plugin: KakaoBookSearchPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	/* 연결 테스트 버튼을 Setting 한 줄에 붙입니다. (새/옛 방식 공용) */
	private addTestButton(setting: Setting): void {
		setting.addButton((button) =>
			button
				.setButtonText("테스트 요청 보내기")
				.setCta()
				.onClick(async () => {
					button.setDisabled(true);
					button.setButtonText("테스트 중...");
					await this.plugin.testApiKey();
					button.setDisabled(false);
					button.setButtonText("테스트 요청 보내기");
				})
		);
	}

	/* 커스텀 템플릿 텍스트박스를 Setting 한 줄에 붙입니다. (새/옛 방식 공용)
	   기본 textarea 컨트롤은 폭이 좁아서, 넓은 편집 영역을 쓰려고 직접 그립니다. */
	private addTemplateTextArea(setting: Setting): void {
		setting.setClass("kakao-book-search-template-setting").addTextArea((text) => {
			text
				.setPlaceholder(DEFAULT_TEMPLATE)
				.setValue(this.plugin.settings.customTemplateText)
				.onChange(async (value) => {
					this.plugin.settings.customTemplateText = value;
					await this.plugin.saveSettings();
				});
			text.inputEl.rows = 12;
			text.inputEl.addClass("kakao-book-search-template-textarea");
		});
	}

	/**
	 * 옵시디언 1.13.0부터 쓰는 "선언형" 설정 방식입니다.
	 * 화면을 직접 그리는 대신 "어떤 설정이 있는지" 목록만 돌려주면
	 * 옵시디언이 화면을 그려주고, 설정 검색창에도 자동으로 노출됩니다.
	 */
	getSettingDefinitions(): SettingDefinitionItem[] {
		return [
			{
				name: "카카오 REST API 키",
				desc: buildApiKeyDesc(),
				aliases: ["kakao", "api key", "카카오", "API"],
				control: { type: "text", key: "apiKey", placeholder: "REST API 키" },
			},
			{
				name: "연결 테스트",
				desc: TEST_DESC,
				render: (setting) =>
					this.addTestButton(setting.setName("연결 테스트").setDesc(TEST_DESC)),
			},
			{
				name: "책 노트 저장 경로",
				desc: FOLDER_DESC,
				control: { type: "text", key: "newFileLocation", placeholder: "예: Books" },
			},
			{
				name: "책 노트 제목",
				desc: FILENAME_DESC,
				control: { type: "text", key: "newFileNameFormat", placeholder: "{{title}}" },
			},
			{
				name: "템플릿",
				desc: buildTemplateDesc(),
				control: { type: "toggle", key: "useCustomTemplate" },
			},
			{
				name: "커스텀 템플릿 내용",
				desc: CUSTOM_TEMPLATE_DESC,
				render: (setting) =>
					this.addTemplateTextArea(
						setting.setName("커스텀 템플릿 내용").setDesc(CUSTOM_TEMPLATE_DESC)
					),
			},
			{
				name: "노트 생성 후 열기",
				desc: "노트를 생성한 뒤 자동으로 열지 여부를 정합니다.",
				control: { type: "toggle", key: "autoOpenNewNote" },
			},
			{
				name: "검색 목록에 책 표지 이미지 보여주기",
				desc: "검색 결과 목록에 책 표지 이미지를 보여줄지 정합니다.",
				control: { type: "toggle", key: "showCoverImagesInSearch" },
			},
		];
	}

	getControlValue(key: string): unknown {
		return this.plugin.settings[key as keyof KakaoBookSearchSettings];
	}

	/* 선언형 컨트롤 값이 바뀔 때 호출됩니다. 저장 전에 값을 정리합니다. */
	async setControlValue(key: string, value: unknown): Promise<void> {
		const settings = this.plugin.settings;
		switch (key) {
			case "apiKey":
				settings.apiKey = cleanApiKey(String(value));
				break;
			case "newFileLocation":
				settings.newFileLocation = String(value).trim();
				break;
			case "newFileNameFormat":
				settings.newFileNameFormat = String(value);
				break;
			case "useCustomTemplate":
			case "autoOpenNewNote":
			case "showCoverImagesInSearch":
				settings[key] = Boolean(value);
				break;
			default:
				return;
		}
		await this.plugin.saveSettings();
	}

	/**
	 * 옵시디언 1.13.0 미만 사용자를 위한 옛 방식(직접 그리기)입니다.
	 * 1.13.0 이상에서는 getSettingDefinitions()가 대신 쓰이므로 호출되지 않습니다.
	 */
	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl)
			.setName("카카오 REST API 키")
			.setDesc(buildApiKeyDesc())
			.addText((text) =>
				text
					.setPlaceholder("REST API 키")
					.setValue(this.plugin.settings.apiKey)
					.onChange(async (value) => {
						this.plugin.settings.apiKey = cleanApiKey(value);
						await this.plugin.saveSettings();
					})
			);

		this.addTestButton(new Setting(containerEl).setName("연결 테스트").setDesc(TEST_DESC));

		new Setting(containerEl)
			.setName("책 노트 저장 경로")
			.setDesc(FOLDER_DESC)
			.addText((text) =>
				text
					.setPlaceholder("예: Books")
					.setValue(this.plugin.settings.newFileLocation)
					.onChange(async (value) => {
						this.plugin.settings.newFileLocation = value.trim();
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("책 노트 제목")
			.setDesc(FILENAME_DESC)
			.addText((text) =>
				text
					.setPlaceholder("{{title}}")
					.setValue(this.plugin.settings.newFileNameFormat)
					.onChange(async (value) => {
						this.plugin.settings.newFileNameFormat = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("템플릿")
			.setDesc(buildTemplateDesc())
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.useCustomTemplate)
					.onChange(async (value) => {
						this.plugin.settings.useCustomTemplate = value;
						await this.plugin.saveSettings();
					})
			);

		this.addTemplateTextArea(
			new Setting(containerEl).setName("커스텀 템플릿 내용").setDesc(CUSTOM_TEMPLATE_DESC)
		);

		new Setting(containerEl)
			.setName("노트 생성 후 열기")
			.setDesc("노트를 생성한 뒤 자동으로 열지 여부를 정합니다.")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.autoOpenNewNote)
					.onChange(async (value) => {
						this.plugin.settings.autoOpenNewNote = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("검색 목록에 책 표지 이미지 보여주기")
			.setDesc("검색 결과 목록에 책 표지 이미지를 보여줄지 정합니다.")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.showCoverImagesInSearch)
					.onChange(async (value) => {
						this.plugin.settings.showCoverImagesInSearch = value;
						await this.plugin.saveSettings();
					})
			);
	}
}
