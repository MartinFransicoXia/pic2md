const {
  Plugin,
  PluginSettingTab,
  Setting,
  Notice,
  TFile,
  TFolder,
  Modal,
  MarkdownView,
  normalizePath
} = require("obsidian");

const IMAGE_PATTERN = /!\[\[(.+?)(?:\|.+?)?\]\]|!\[([^\]]*)\]\(([^)]+)\)/g;
const CACHE_ITEM_PATTERN = /<!-- OCR_ITEM_START:([^>]+) -->\n([\s\S]*?)\n<!-- OCR_ITEM_END -->/g;
const CACHE_ROOT_DIR = "pic2md-cache";

const DEFAULT_SETTINGS = {
  provider: "ollama",
  ollamaVisionBaseUrl: "http://127.0.0.1:11434",
  ollamaPolishBaseUrl: "http://127.0.0.1:11434",
  visionModel: "qwen2.5vl:7b",
  polishModel: "qwen2.5vl:7b",
  openaiVisionBaseUrl: "https://api.openai.com/v1",
  openaiPolishBaseUrl: "https://api.openai.com/v1",
  openaiVisionApiKey: "",
  openaiPolishApiKey: "",
  openaiVisionModel: "gpt-4.1-mini",
  openaiPolishModel: "gpt-4.1-mini",
  requestTimeoutMs: 120000,
  maxChunkChars: 15000,
  imageConcurrency: 3,
  debugLogging: true,
  generateImageGallery: true,
  outputSuffix: ".ocr",
  treeSelectionExpandedPaths: [],
  imageExtractPrompt: [
    "你将看到一张课程笔记或资料图片。",
    "请输出该图片的 Markdown 转写稿，并做轻微润色让语句更通顺。",
    "要求：",
    "1. 优先保留原始信息，不要编造图片里没有的内容。",
    "2. 允许适度调整语序、补足省略主语、统一术语写法。",
    "3. 公式使用 Markdown 数学格式，行内公式用 $...$，块级公式用 $$...$$。",
    "4. 实在看不清或无法确定的内容标记为 [无法辨认]。",
    "5. 只输出 Markdown 正文，不要额外解释。"
  ].join("\n"),
  finalPolishPrompt: [
    "你将收到按图片顺序整理的多段 OCR 笔记文本。",
    "请在尽量保留原始内容的前提下，整理成一份连续、流畅、结构清晰的课程笔记（Markdown）。",
    "要求：",
    "1. 允许适度增删改以提升连贯性，但不要引入明显超出原文的新知识点。",
    "2. 对重复内容合并，对碎片内容补全衔接语。",
    "3. 公式统一使用 Markdown 数学格式。",
    "4. 仍无法确定的内容保留 [无法辨认] 标记，不要猜测。",
    "5. 注意识别文本中的层级结构。",
    "6. 只输出最终 Markdown 正文，不要解释处理过程。"
  ].join("\n")
};

module.exports = class Pic2MdOcrPlugin extends Plugin {
  async onload() {
    await this.loadSettings();

    this.statusBarItem = this.addStatusBarItem();
    this.setStatus("Pic2Md OCR ready");

    this.addRibbonIcon("file-image", "选择图片转文本方式", async () => {
      await this.openPrimaryActionModal();
    });

    this.addCommand({
      id: "generate-note-from-images-in-current-note",
      name: "整理当前笔记中的图片为文本",
      callback: async () => {
        await this.generateNoteFromCurrentNoteImages();
      }
    });

    this.addCommand({
      id: "generate-note-from-images-in-folder",
      name: "选择文件夹并将其中图片整理为完整笔记",
      callback: async () => {
        await this.generateNoteFromFolderImages();
      }
    });

    this.addCommand({
      id: "generate-notes-from-batch-tasks",
      name: "批量整理笔记或文件夹中的图片为文本",
      callback: async () => {
        await this.generateNotesFromBatchTasks();
      }
    });

    this.addSettingTab(new Pic2MdOcrSettingTab(this.app, this));
  }

  onunload() {
    this.setStatus("");
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  debugLog(message, extra) {
    if (!this.settings.debugLogging) {
      return;
    }
    if (extra === undefined) {
      console.log(`[Pic2Md OCR] ${message}`);
    } else {
      console.log(`[Pic2Md OCR] ${message}`, extra);
    }
  }

  setStatus(text) {
    if (this.statusBarItem) {
      this.statusBarItem.setText(text);
    }
  }

  getActiveMarkdownFile() {
    const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
    const activeFile = activeView?.file || this.app.workspace.getActiveFile();
    return activeFile instanceof TFile && activeFile.extension === "md" ? activeFile : null;
  }

  createTaskSource(target) {
    if (target instanceof TFolder) {
      return {
        kind: "folder",
        path: target.path,
        title: target.name,
        folder: target
      };
    }

    return {
      kind: "note",
      path: target.path,
      title: target.basename,
      file: target
    };
  }

  async openPrimaryActionModal() {
    return new Promise((resolve) => {
      const modal = new ActionSelectionModal(this.app, async (action) => {
        resolve(action);
        if (action === "current-note") {
          await this.generateNoteFromCurrentNoteImages();
        } else if (action === "single-folder") {
          await this.generateNoteFromFolderImages();
        } else if (action === "batch-tasks") {
          await this.generateNotesFromBatchTasks();
        } else if (action === "tree-selection") {
          await this.generateNotesFromTreeSelection();
        }
      });
      modal.open();
    });
  }

  async generateNoteFromCurrentNoteImages() {
    const activeFile = this.getActiveMarkdownFile();

    if (!activeFile) {
      this.debugLog("current note processing cancelled: no active markdown note");
      new Notice("当前没有可处理的 Markdown 笔记。");
      return;
    }

    await this.processTaskSourcesSequentially([this.createTaskSource(activeFile)]);
  }

  async generateNoteFromFolderImages() {
    const activeFile = this.getActiveMarkdownFile();
    const selectedFolder = await this.promptForFolderPath(activeFile?.parent?.path || "");

    if (!selectedFolder) {
      this.debugLog("folder selection cancelled");
      new Notice("已取消文件夹选择。");
      return;
    }

    await this.processTaskSourcesSequentially([this.createTaskSource(selectedFolder)]);
  }

  async generateNotesFromBatchTasks() {
    const taskSources = await this.promptForBatchTaskSources();

    if (!taskSources || taskSources.length === 0) {
      this.debugLog("batch task selection cancelled");
      new Notice("已取消批量任务选择。");
      return;
    }

    await this.processTaskSourcesSequentially(taskSources);
  }

  async generateNotesFromTreeSelection() {
    const taskSources = await this.promptForTreeTaskSources();

    if (!taskSources || taskSources.length === 0) {
      this.debugLog("tree selection cancelled");
      new Notice("已取消树状选择。");
      return;
    }

    await this.processTaskSourcesSequentially(taskSources);
  }

  async processTaskSourcesSequentially(taskSources) {
    this.debugLog("task processing start", {
      taskCount: taskSources.length,
      tasks: taskSources.map((task) => ({ kind: task.kind, path: task.path }))
    });

    const failures = [];
    for (let index = 0; index < taskSources.length; index += 1) {
      const taskSource = taskSources[index];
      const label = taskSource.kind === "folder" ? `文件夹 ${taskSource.title}` : `笔记 ${taskSource.title}`;
      this.setStatus(`Pic2Md OCR: task ${index + 1}/${taskSources.length}`);
      new Notice(`开始处理 第 ${index + 1}/${taskSources.length} 个任务：${label}`, 2500);

      try {
        await this.processTaskSource(taskSource, index, taskSources.length);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failures.push({
          kind: taskSource.kind,
          path: taskSource.path,
          message
        });
        this.debugLog("task processing failed", {
          kind: taskSource.kind,
          path: taskSource.path,
          error: message
        });
        console.error("[Pic2Md OCR] Task failed", {
          kind: taskSource.kind,
          path: taskSource.path,
          message
        });
        new Notice(`任务处理失败：${taskSource.path}`, 5000);
      }
    }

    this.setStatus(`Pic2Md OCR: batch done ${taskSources.length}/${taskSources.length}`);
    if (failures.length) {
      new Notice(`批量处理完成，${failures.length} 个任务失败，详见控制台日志`, 7000);
    } else {
      new Notice(`全部 ${taskSources.length} 个任务已完成`, 5000);
    }
  }

  async processTaskSource(taskSource, taskIndex = 0, taskTotal = 1) {
    this.debugLog("selected task source", {
      kind: taskSource.kind,
      path: taskSource.path,
      taskIndex: taskIndex + 1,
      taskTotal
    });

    const imageResult =
      taskSource.kind === "folder"
        ? this.collectResolvedImagesFromFolder(taskSource.folder)
        : await this.collectResolvedImagesFromNote(taskSource.file);

    const { resolvedImages, unresolvedTargets } = imageResult;
    this.debugLog(
      "resolved task images",
      resolvedImages.map(({ file, ref }) => ({ file: file.path, target: ref.target, syntax: ref.syntax }))
    );

    if (resolvedImages.length === 0) {
      new Notice(taskSource.kind === "folder" ? "所选文件夹中没有图片。" : "当前笔记中没有可识别的图片。");
      return;
    }

    const cachePath = this.getCachePath(taskSource);
    const cacheFile = this.app.vault.getAbstractFileByPath(cachePath);
    let cacheMap = new Map();

    if (cacheFile instanceof TFile) {
      cacheMap = this.parseCache(await this.app.vault.read(cacheFile));
      this.debugLog("loaded cache file", { cachePath, items: cacheMap.size });
    }

    const providerLabel = this.settings.provider === "ollama" ? "Ollama" : "OpenAI-compatible";
    new Notice(
      `开始处理${taskSource.kind === "folder" ? "文件夹" : "笔记"} ${taskSource.path} 中的 ${resolvedImages.length} 张图片，提供方：${providerLabel}`,
      4000
    );
    this.setStatus(`Pic2Md OCR: 0/${resolvedImages.length}`);

    const tasks = [];
    const scheduledKeys = new Set();
    let completedCount = 0;
    for (let index = 0; index < resolvedImages.length; index += 1) {
      const { file, ref } = resolvedImages[index];
      const cacheKey = this.getCacheKey(ref, file);
      const fingerprint = this.buildFingerprint(file);
      const cached = cacheMap.get(cacheKey);

      if (cached && cached.fingerprint === fingerprint && cached.text) {
        this.debugLog("cache hit", { cacheKey, file: file.path });
        continue;
      }

      if (scheduledKeys.has(cacheKey)) {
        continue;
      }
      scheduledKeys.add(cacheKey);

      tasks.push(async () => {
        this.debugLog("ocr start", { index: index + 1, total: resolvedImages.length, file: file.path });

        try {
          const extractedText = await this.extractImageMarkdown(file);
          cacheMap.set(cacheKey, {
            filePath: file.path,
            fingerprint,
            text: extractedText.trim() || "[无识别结果]"
          });
          this.debugLog("ocr success", {
            file: file.path,
            outputLength: (extractedText || "").trim().length
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          cacheMap.set(cacheKey, {
            filePath: file.path,
            fingerprint,
            text: `[识别失败] ${message}`
          });
          this.debugLog("ocr failed", { file: file.path, error: message });
        } finally {
          completedCount += 1;
          this.setStatus(`Pic2Md OCR: ${completedCount}/${resolvedImages.length}`);
        }
      });
    }

    await this.runTasksWithConcurrency(tasks, Number(this.settings.imageConcurrency) || DEFAULT_SETTINGS.imageConcurrency);

    for (let index = 0; index < resolvedImages.length; index += 1) {
      const { file, ref } = resolvedImages[index];
      const cacheKey = this.getCacheKey(ref, file);
      if (!cacheMap.has(cacheKey)) {
        cacheMap.set(cacheKey, {
          filePath: file.path,
          fingerprint: this.buildFingerprint(file),
          text: "[缺失识别结果]"
        });
      }
    }

    const orderedSections = resolvedImages.map(({ file, ref }, idx) => {
      const cacheKey = this.getCacheKey(ref, file);
      const cacheItem = cacheMap.get(cacheKey);
      const body = cacheItem?.text || "[缺失识别结果]";
      return `### 第${idx + 1}张：${file.name}\n${body}`;
    });

    this.setStatus("Pic2Md OCR: polishing");

    let polishedText = "";
    let polishFailed = false;
    try {
      this.debugLog("polish start", { sectionCount: orderedSections.length });
      polishedText = await this.summarizeInChunks(orderedSections);
      this.debugLog("polish success", { outputLength: polishedText.length });
    } catch (error) {
      polishFailed = true;
      const message = error instanceof Error ? error.message : String(error);
      this.debugLog("polish failed", { error: message });
      polishedText = [
        "## 汇总失败回退",
        "",
        `- 原因: ${message}`,
        "- 以下为按图片顺序拼接的原始识别结果",
        "",
        ...orderedSections
      ].join("\n");
    }

    const cacheMarkdown = this.buildCacheMarkdown(taskSource.title, cacheMap, resolvedImages);
    await this.upsertFile(cachePath, cacheMarkdown);
    this.debugLog("cache written", { cachePath, bytes: cacheMarkdown.length });

    const finalMarkdown = this.buildFinalMarkdown({
      taskSource,
      resolvedImages,
      polishedText,
      orderedSections,
      polishFailed,
      unresolvedTargets
    });

    if (taskSource.kind === "note") {
      await this.app.vault.modify(taskSource.file, finalMarkdown);
      this.debugLog("updated note file", { path: taskSource.file.path, bytes: finalMarkdown.length });
    } else {
      const outputPath = this.getOutputPath(taskSource.folder);
      await this.upsertFile(outputPath, finalMarkdown);
      this.debugLog("output written", { outputPath, bytes: finalMarkdown.length });
    }

    this.setStatus(`Pic2Md OCR: done ${resolvedImages.length}/${resolvedImages.length}`);
    new Notice(
      taskSource.kind === "note"
        ? `处理完成，已更新笔记：${taskSource.file.name}`
        : `处理完成，已生成笔记：${this.getOutputPath(taskSource.folder)}`,
      6000
    );
  }

  collectResolvedImagesFromFolder(folder) {
    const resolvedImages = this.getImageFilesInFolder(folder).map((file) => ({
      ref: { target: file.path, raw: `![[${file.path}]]`, syntax: "folder" },
      file
    }));

    return {
      resolvedImages,
      unresolvedTargets: []
    };
  }

  async collectResolvedImagesFromNote(noteFile) {
    const markdown = await this.app.vault.read(noteFile);
    const refs = this.extractImageRefs(markdown);
    const resolvedImages = [];
    const unresolvedTargets = [];

    for (const ref of refs) {
      const file = await this.resolveImageFile(ref.target, noteFile);
      if (file) {
        resolvedImages.push({ ref, file });
      } else {
        unresolvedTargets.push(ref.target);
      }
    }

    return {
      resolvedImages,
      unresolvedTargets
    };
  }

  async runTasksWithConcurrency(taskFactories, concurrency) {
    const limit = Math.max(1, Number(concurrency) || 1);
    let nextIndex = 0;

    this.debugLog("ocr concurrency config", {
      concurrency: limit,
      taskCount: taskFactories.length
    });

    const worker = async () => {
      while (nextIndex < taskFactories.length) {
        const current = nextIndex;
        nextIndex += 1;
        await taskFactories[current]();
      }
    };

    const workers = Array.from({ length: Math.min(limit, taskFactories.length) }, () => worker());
    await Promise.all(workers);
  }

  async promptForFolderPath(defaultPath) {
    return new Promise((resolve) => {
      this.debugLog("open folder path prompt", { defaultPath });
      const modal = new FolderPathInputModal(this.app, defaultPath, (path) => {
        if (!path) {
          resolve(null);
          return;
        }

        const folder = this.app.vault.getAbstractFileByPath(path);
        if (!(folder instanceof TFolder)) {
          new Notice(`未找到文件夹：${path}`);
          resolve(null);
          return;
        }

        resolve(folder);
      });
      modal.open();
    });
  }

  async promptForBatchTaskSources() {
    return new Promise((resolve) => {
      const modal = new BatchTaskInputModal(this.app, (entries) => {
        if (!entries || entries.length === 0) {
          resolve(null);
          return;
        }

        const taskSources = [];
        const missing = [];
        entries.forEach((entry) => {
          const item = this.app.vault.getAbstractFileByPath(entry.path);
          if (item instanceof TFolder) {
            taskSources.push(this.createTaskSource(item));
            return;
          }
          if (item instanceof TFile && item.extension === "md") {
            taskSources.push(this.createTaskSource(item));
            return;
          }
          missing.push(entry.path);
        });

        if (missing.length) {
          new Notice(`以下路径未找到，已忽略：${missing.join("；")}`, 5000);
        }

        resolve(taskSources.length ? taskSources : null);
      });
      modal.open();
    });
  }

  async promptForTreeTaskSources() {
    return new Promise((resolve) => {
      const modal = new TreeTaskInputModal(
        this.app,
        this.settings.treeSelectionExpandedPaths || [],
        async (result) => {
          this.settings.treeSelectionExpandedPaths = result?.expandedPaths || [];
          await this.saveSettings();

          if (!result?.entries || result.entries.length === 0) {
            resolve(null);
            return;
          }

          const taskSources = this.expandTreeEntriesToTaskSources(result.entries);
          if (!taskSources.length) {
            new Notice("所选节点中没有可处理的图片目标。");
          }
          resolve(taskSources.length ? taskSources : null);
        }
      );
      modal.open();
    });
  }

  expandTreeEntriesToTaskSources(entries) {
    const taskSourceMap = new Map();
    const missing = [];

    entries.forEach((entry) => {
      const item = this.app.vault.getAbstractFileByPath(entry.path);
      if (item instanceof TFile && item.extension === "md") {
        const taskSource = this.createTaskSource(item);
        taskSourceMap.set(`${taskSource.kind}:${taskSource.path}`, taskSource);
        return;
      }

      if (item instanceof TFolder) {
        const minimalFolders = this.collectMinimalImageFolders(item);
        minimalFolders.forEach((folder) => {
          const taskSource = this.createTaskSource(folder);
          taskSourceMap.set(`${taskSource.kind}:${taskSource.path}`, taskSource);
        });
        return;
      }

      missing.push(entry.path);
    });

    if (missing.length) {
      new Notice(`以下路径未找到，已忽略：${missing.join("；")}`, 5000);
    }

    return [...taskSourceMap.values()];
  }

  collectMinimalImageFolders(folder) {
    const descendantTargets = this.getChildFolders(folder).flatMap((childFolder) =>
      this.collectMinimalImageFolders(childFolder)
    );

    if (descendantTargets.length > 0) {
      return descendantTargets;
    }

    return this.getImageFilesInFolder(folder).length > 0 ? [folder] : [];
  }

  getChildFolders(folder) {
    return folder.children
      .filter((item) => item instanceof TFolder)
      .sort((a, b) => a.path.localeCompare(b.path, "zh-CN", { numeric: true, sensitivity: "base" }));
  }

  getImageFilesInFolder(folder) {
    return folder.children
      .filter((item) => item instanceof TFile && this.isImageFile(item))
      .sort((a, b) => a.name.localeCompare(b.name, "zh-CN", { numeric: true, sensitivity: "base" }));
  }

  extractImageRefs(markdown) {
    const refs = [];
    for (const match of markdown.matchAll(IMAGE_PATTERN)) {
      const target = this.getImageTarget(match);
      if (!target) continue;
      refs.push({
        syntax: match[1] ? "wikilink" : "markdown",
        raw: match[0],
        target
      });
    }
    return refs;
  }

  getImageTarget(match) {
    if (match[1]) {
      return match[1].trim();
    }

    const markdownTarget = (match[3] || "").trim();
    const unwrapped = markdownTarget.replace(/^<|>$/g, "");
    const withoutTitle = unwrapped.match(/^([^\s]+)(?:\s+["'].+["'])?$/);
    return decodeURIComponent((withoutTitle ? withoutTitle[1] : unwrapped).trim());
  }

  async resolveImageFile(target, currentFile) {
    if (!target || /^https?:\/\//i.test(target) || /^data:/i.test(target)) {
      return null;
    }

    const metadataMatch = this.app.metadataCache.getFirstLinkpathDest(target, currentFile.path);
    if (metadataMatch instanceof TFile && this.isImageFile(metadataMatch)) {
      return metadataMatch;
    }

    const relativePath = target.startsWith("/") ? target.slice(1) : normalizePath(`${currentFile.parent?.path || ""}/${target}`);
    const directMatch = this.app.vault.getAbstractFileByPath(relativePath);
    if (directMatch instanceof TFile && this.isImageFile(directMatch)) {
      return directMatch;
    }

    return this.app.vault.getFiles().find((file) => file.name === target && this.isImageFile(file)) || null;
  }

  isImageFile(file) {
    return ["png", "jpg", "jpeg", "webp", "bmp", "gif", "tif", "tiff", "heic", "svg"].includes(
      file.extension.toLowerCase()
    );
  }

  buildFingerprint(file) {
    return `${file.path}|${file.stat.mtime}|${file.stat.size}`;
  }

  getCacheKey(ref, file) {
    return ref.target || file.path;
  }

  getCachePath(taskSource) {
    const scope = taskSource.kind === "note" ? "notes" : "folders";
    const slug = this.sanitizeSegment(taskSource.title || "item");
    const hash = this.hashString(`${taskSource.kind}:${taskSource.path}`);
    return normalizePath(`${CACHE_ROOT_DIR}/${scope}/${slug}-${hash}.ocr-cache.md`);
  }

  getOutputPath(target) {
    const suffix = (this.settings.outputSuffix || ".ocr").trim();
    return normalizePath(`${target.path}/${target.name}${suffix}.md`);
  }

  sanitizeSegment(value) {
    const sanitized = String(value || "")
      .trim()
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "");
    return sanitized || "item";
  }

  hashString(value) {
    let hash = 0;
    const input = String(value || "");
    for (let index = 0; index < input.length; index += 1) {
      hash = (hash * 31 + input.charCodeAt(index)) >>> 0;
    }
    return hash.toString(16).padStart(8, "0");
  }

  async extractImageMarkdown(file) {
    const binary = await this.app.vault.readBinary(file);
    const base64 = this.arrayBufferToBase64(binary);

    if (this.settings.provider === "ollama") {
      return this.callOllamaImage(base64);
    }

    return this.callOpenAiCompatibleImage(base64, file);
  }

  async summarizeInChunks(sections) {
    const chunks = [];
    let buffer = "";
    const maxChunkChars = Number(this.settings.maxChunkChars) || DEFAULT_SETTINGS.maxChunkChars;

    for (const section of sections) {
      const candidate = buffer ? `${buffer}\n\n${section}` : section;
      if (candidate.length > maxChunkChars && buffer) {
        chunks.push(buffer);
        buffer = section;
      } else {
        buffer = candidate;
      }
    }

    if (buffer) {
      chunks.push(buffer);
    }

    this.debugLog("summarize chunk split", {
      sectionCount: sections.length,
      chunkCount: chunks.length,
      maxChunkChars
    });

    if (chunks.length === 1) {
      return this.callTextModel(this.settings.finalPolishPrompt, chunks[0]);
    }

    const partials = [];
    for (let index = 0; index < chunks.length; index += 1) {
      const partial = await this.callTextModel(
        [
          "你将收到一部分 OCR 笔记内容。",
          "请先整理这一部分内容，尽量保留信息，不要编造。",
          "无法确定的内容保留 [无法辨认]。",
          "只输出 Markdown 正文。"
        ].join("\n"),
        chunks[index]
      );
      partials.push(`## 分片 ${index + 1}\n${partial}`);
    }

    return this.callTextModel(this.settings.finalPolishPrompt, partials.join("\n\n"));
  }

  async callTextModel(prompt, text) {
    if (this.settings.provider === "ollama") {
      return this.callOllamaText(prompt, text);
    }
    return this.callOpenAiCompatibleText(prompt, text);
  }

  async callOllamaImage(base64) {
    const url = this.joinUrl(this.settings.ollamaVisionBaseUrl, "api/chat");
    this.debugLog("request ollama image", { url, model: this.settings.visionModel });
    const response = await this.fetchWithTimeout(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: this.settings.visionModel,
        stream: false,
        messages: [
          {
            role: "user",
            content: this.settings.imageExtractPrompt,
            images: [base64]
          }
        ]
      })
    });

    const data = await response.json();
    const content = data?.message?.content;
    if (!content) {
      throw new Error("Ollama 返回内容为空。");
    }
    return String(content).trim();
  }

  async callOllamaText(prompt, text) {
    const url = this.joinUrl(this.settings.ollamaPolishBaseUrl, "api/chat");
    this.debugLog("request ollama text", {
      url,
      model: this.settings.polishModel,
      promptLength: prompt.length,
      textLength: text.length
    });
    const response = await this.fetchWithTimeout(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: this.settings.polishModel,
        stream: false,
        messages: [
          {
            role: "user",
            content: `${prompt}\n\n以下是待整理内容：\n\n${text}`
          }
        ]
      })
    });

    const data = await response.json();
    const content = data?.message?.content;
    if (!content) {
      throw new Error("Ollama 返回内容为空。");
    }
    return String(content).trim();
  }

  async callOpenAiCompatibleImage(base64, file) {
    const url = this.joinChatCompletionsUrl(this.settings.openaiVisionBaseUrl);
    this.debugLog("request openai-compatible image", {
      url,
      model: this.settings.openaiVisionModel,
      file: file.path
    });
    const response = await this.fetchWithTimeout(url, {
      method: "POST",
      headers: this.buildOpenAiHeaders(this.settings.openaiVisionApiKey),
      body: JSON.stringify({
        model: this.settings.openaiVisionModel,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: this.settings.imageExtractPrompt
              },
              {
                type: "image_url",
                image_url: {
                  url: `data:${this.getMimeType(file.extension)};base64,${base64}`
                }
              }
            ]
          }
        ]
      })
    });

    return this.readOpenAiMessageContent(await response.json());
  }

  async callOpenAiCompatibleText(prompt, text) {
    const url = this.joinChatCompletionsUrl(this.settings.openaiPolishBaseUrl);
    this.debugLog("request openai-compatible text", {
      url,
      model: this.settings.openaiPolishModel,
      promptLength: prompt.length,
      textLength: text.length
    });
    const response = await this.fetchWithTimeout(url, {
      method: "POST",
      headers: this.buildOpenAiHeaders(this.settings.openaiPolishApiKey),
      body: JSON.stringify({
        model: this.settings.openaiPolishModel,
        messages: [
          {
            role: "user",
            content: `${prompt}\n\n以下是待整理内容：\n\n${text}`
          }
        ]
      })
    });

    return this.readOpenAiMessageContent(await response.json());
  }

  readOpenAiMessageContent(data) {
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content === "string" && content.trim()) {
      return content.trim();
    }
    if (Array.isArray(content)) {
      const text = content
        .map((item) => (item && item.type === "text" ? item.text : ""))
        .join("")
        .trim();
      if (text) {
        return text;
      }
    }
    throw new Error("兼容接口返回内容为空。");
  }

  buildOpenAiHeaders(apiKey) {
    const headers = { "Content-Type": "application/json" };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    return headers;
  }

  async fetchWithTimeout(url, options) {
    const controller = new AbortController();
    const timeoutId = window.setTimeout(
      () => controller.abort(),
      Number(this.settings.requestTimeoutMs) || DEFAULT_SETTINGS.requestTimeoutMs
    );

    try {
      this.debugLog("fetch start", { url, method: options?.method || "GET" });
      const response = await fetch(url, { ...options, signal: controller.signal });
      if (!response.ok) {
        const errorText = await response.text().catch(() => "");
        this.debugLog("fetch failed", { url, status: response.status, errorText });
        throw new Error(`HTTP ${response.status}: ${errorText || "请求失败"}`);
      }
      this.debugLog("fetch success", { url, status: response.status });
      return response;
    } catch (error) {
      if (error?.name === "AbortError") {
        this.debugLog("fetch timeout", { url });
        throw new Error("请求超时，请检查接口地址、模型速度或适当调大超时设置。");
      }
      this.debugLog("fetch error", { url, error: error?.message || String(error) });
      throw error;
    } finally {
      window.clearTimeout(timeoutId);
    }
  }

  buildCacheMarkdown(sourceName, cacheMap, resolvedImages) {
    const modelInfo =
      this.settings.provider === "ollama"
        ? `provider=ollama; vision=${this.settings.visionModel}; polish=${this.settings.polishModel}`
        : `provider=openai-compatible; vision=${this.settings.openaiVisionModel}; polish=${this.settings.openaiPolishModel}`;

    const lines = [
      `# OCR Cache - ${sourceName}`,
      "",
      `- 更新时间: ${new Date().toLocaleString()}`,
      `- 模型: ${modelInfo}`,
      "",
      "<!-- 此文件由插件自动维护 -->",
      ""
    ];

    const writtenKeys = new Set();
    for (const { file, ref } of resolvedImages) {
      const cacheKey = this.getCacheKey(ref, file);
      if (writtenKeys.has(cacheKey)) {
        continue;
      }
      writtenKeys.add(cacheKey);
      const item = cacheMap.get(cacheKey);
      if (!item) continue;
      lines.push(`<!-- OCR_ITEM_START:${this.escapeMarker(cacheKey)} -->`);
      lines.push(`<!-- OCR_FILE:${this.escapeMarker(item.filePath || file.path)} -->`);
      lines.push(`<!-- OCR_FINGERPRINT:${this.escapeMarker(item.fingerprint || "")} -->`);
      lines.push(item.text || "");
      lines.push("<!-- OCR_ITEM_END -->");
      lines.push("");
    }

    return lines.join("\n");
  }

  parseCache(markdown) {
    const map = new Map();
    let match;
    while ((match = CACHE_ITEM_PATTERN.exec(markdown)) !== null) {
      const key = this.unescapeMarker(match[1].trim());
      const payload = (match[2] || "").trim();
      const filePathMatch = payload.match(/^<!-- OCR_FILE:(.+?) -->$/m);
      const fingerprintMatch = payload.match(/^<!-- OCR_FINGERPRINT:(.+?) -->$/m);
      const text = payload
        .replace(/^<!-- OCR_FILE:.+? -->\n?/m, "")
        .replace(/^<!-- OCR_FINGERPRINT:.+? -->\n?/m, "")
        .trim();
      map.set(key, {
        filePath: filePathMatch ? this.unescapeMarker(filePathMatch[1].trim()) : "",
        fingerprint: fingerprintMatch ? this.unescapeMarker(fingerprintMatch[1].trim()) : "",
        text
      });
    }
    return map;
  }

  buildFinalMarkdown({ taskSource, resolvedImages, polishedText, orderedSections, polishFailed, unresolvedTargets }) {
    const providerModels =
      this.settings.provider === "ollama"
        ? {
            provider: "Ollama",
            vision: this.settings.visionModel,
            polish: this.settings.polishModel
          }
        : {
            provider: "OpenAI-compatible",
            vision: this.settings.openaiVisionModel,
            polish: this.settings.openaiPolishModel
          };

    const problems = orderedSections
      .filter((section) => section.includes("[无法辨认]") || section.includes("[识别失败]"))
      .map((section) => {
        const titleLine = section.split("\n")[0] || "";
        return `- ${titleLine.replace(/^###\s*/, "")}`;
      });

    (unresolvedTargets || []).forEach((target) => {
      problems.push(`- 未找到图片引用：${target}`);
    });

    const lines = [
      `# ${taskSource.title}`,
      "",
      `- 生成时间: ${new Date().toLocaleString()}`,
      taskSource.kind === "note" ? `- 来源笔记: [[${taskSource.file.path}]]` : `- 来源文件夹: ${taskSource.folder.path}`,
      `- 服务提供方: ${providerModels.provider}`,
      `- 图片识别模型: ${providerModels.vision}`,
      `- 汇总排版模型: ${providerModels.polish}`,
      `- 图片总数: ${resolvedImages.length}`,
      polishFailed ? "- 汇总状态: 失败（已回退到原始识别结果）" : "- 汇总状态: 成功",
      ""
    ];

    if (this.settings.generateImageGallery) {
      lines.push("## 笔记图片", "");
      resolvedImages.forEach(({ file }, index) => {
        lines.push(`${index + 1}. ![[${file.path}]]`);
      });
      lines.push("");
    }

    lines.push("## 整理后的连续文本笔记", "", polishedText.trim() || "[汇总结果为空]", "");
    lines.push("## 识别异常标记", "", problems.length ? problems.join("\n") : "- 无");

    return `${lines.join("\n").trimEnd()}\n`;
  }

  async ensureFolderPath(folderPath) {
    const normalized = normalizePath(folderPath || "").replace(/^\/+/, "");
    if (!normalized) {
      return;
    }

    const segments = normalized.split("/").filter(Boolean);
    let currentPath = "";
    for (const segment of segments) {
      currentPath = currentPath ? `${currentPath}/${segment}` : segment;
      const existing = this.app.vault.getAbstractFileByPath(currentPath);
      if (!existing) {
        await this.app.vault.createFolder(currentPath);
      }
    }
  }

  async upsertFile(path, content) {
    const normalizedPath = normalizePath(path);
    const lastSlash = normalizedPath.lastIndexOf("/");
    if (lastSlash !== -1) {
      await this.ensureFolderPath(normalizedPath.slice(0, lastSlash));
    }

    const file = this.app.vault.getAbstractFileByPath(normalizedPath);
    if (file instanceof TFile) {
      await this.app.vault.modify(file, content);
    } else {
      await this.app.vault.create(normalizedPath, content);
    }
  }

  escapeMarker(value) {
    return String(value).replace(/\\/g, "\\\\").replace(/>/g, "\\>");
  }

  unescapeMarker(value) {
    return String(value).replace(/\\>/g, ">").replace(/\\\\/g, "\\");
  }

  joinUrl(baseUrl, suffix) {
    return `${String(baseUrl || "").replace(/\/+$/, "")}/${suffix.replace(/^\/+/, "")}`;
  }

  joinChatCompletionsUrl(baseUrl) {
    const normalized = String(baseUrl || "").replace(/\/+$/, "");
    if (normalized.endsWith("/chat/completions")) {
      return normalized;
    }
    return `${normalized}/chat/completions`;
  }

  getMimeType(extension) {
    const map = {
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      gif: "image/gif",
      webp: "image/webp",
      bmp: "image/bmp",
      tif: "image/tiff",
      tiff: "image/tiff",
      heic: "image/heic",
      svg: "image/svg+xml"
    };
    return map[String(extension || "").toLowerCase()] || "application/octet-stream";
  }

  arrayBufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    const chunkSize = 0x8000;
    let binary = "";

    for (let index = 0; index < bytes.length; index += chunkSize) {
      const chunk = bytes.subarray(index, index + chunkSize);
      binary += String.fromCharCode(...chunk);
    }

    return window.btoa(binary);
  }
};

class Pic2MdOcrSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "Pic2Md OCR 设置" });

    new Setting(containerEl)
      .setName("服务提供方")
      .setDesc("选择直接调用 Ollama，或使用 OpenAI 兼容接口。")
      .addDropdown((dropdown) => {
        dropdown
          .addOption("ollama", "Ollama")
          .addOption("openai-compatible", "OpenAI-compatible")
          .setValue(this.plugin.settings.provider)
          .onChange(async (value) => {
            this.plugin.settings.provider = value;
            await this.plugin.saveSettings();
            this.display();
          });
      });

    new Setting(containerEl)
      .setName("缓存目录")
      .setDesc(`OCR 缓存会统一写入 Vault 根目录下的 ${CACHE_ROOT_DIR}/。`)
      .addText((text) => {
        text.setValue(CACHE_ROOT_DIR);
        text.setDisabled(true);
        text.inputEl.style.width = "100%";
      });

    new Setting(containerEl)
      .setName("输出后缀")
      .setDesc("仅用于文件夹模式。例如 .ocr 会生成 文件夹名.ocr.md；留空则直接输出 文件夹名.md。")
      .addText((text) => {
        text
          .setPlaceholder(".ocr")
          .setValue(this.plugin.settings.outputSuffix)
          .onChange(async (value) => {
            this.plugin.settings.outputSuffix = value.trim();
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("控制台调试日志")
      .setDesc("开启后，会在开发者控制台输出详细运行日志。")
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.debugLogging).onChange(async (value) => {
          this.plugin.settings.debugLogging = value;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName("生成图片区")
      .setDesc("在最终笔记中保留原图列表，当前笔记模式覆盖时也会保留图片区。")
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.settings.generateImageGallery).onChange(async (value) => {
          this.plugin.settings.generateImageGallery = value;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName("图片识别并发数")
      .setDesc("单个任务内最多同时识别多少张图片。并发越高越快，但更容易压满本地模型或接口。")
      .addText((text) => {
        text
          .setPlaceholder("3")
          .setValue(String(this.plugin.settings.imageConcurrency))
          .onChange(async (value) => {
            const parsed = Number(value);
            this.plugin.settings.imageConcurrency =
              Number.isFinite(parsed) && parsed > 0 ? Math.max(1, Math.floor(parsed)) : DEFAULT_SETTINGS.imageConcurrency;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("请求超时")
      .setDesc("单位毫秒。")
      .addText((text) => {
        text
          .setPlaceholder("120000")
          .setValue(String(this.plugin.settings.requestTimeoutMs))
          .onChange(async (value) => {
            const parsed = Number(value);
            this.plugin.settings.requestTimeoutMs =
              Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_SETTINGS.requestTimeoutMs;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("分片长度")
      .setDesc("汇总文本过长时会自动分片处理，这里控制每片字符数上限。")
      .addText((text) => {
        text
          .setPlaceholder("15000")
          .setValue(String(this.plugin.settings.maxChunkChars))
          .onChange(async (value) => {
            const parsed = Number(value);
            this.plugin.settings.maxChunkChars =
              Number.isFinite(parsed) && parsed > 1000 ? parsed : DEFAULT_SETTINGS.maxChunkChars;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("逐图识别提示词")
      .setDesc("控制每张图片转写时的输出方式。")
      .addTextArea((text) => {
        text.setValue(this.plugin.settings.imageExtractPrompt).onChange(async (value) => {
          this.plugin.settings.imageExtractPrompt = value.trim() || DEFAULT_SETTINGS.imageExtractPrompt;
          await this.plugin.saveSettings();
        });
        text.inputEl.rows = 8;
        text.inputEl.style.width = "100%";
      });

    new Setting(containerEl)
      .setName("最终汇总提示词")
      .setDesc("控制如何把多张图片的识别结果整理成一篇完整笔记。")
      .addTextArea((text) => {
        text.setValue(this.plugin.settings.finalPolishPrompt).onChange(async (value) => {
          this.plugin.settings.finalPolishPrompt = value.trim() || DEFAULT_SETTINGS.finalPolishPrompt;
          await this.plugin.saveSettings();
        });
        text.inputEl.rows = 8;
        text.inputEl.style.width = "100%";
      });

    if (this.plugin.settings.provider === "ollama") {
      new Setting(containerEl)
        .setName("图片识别地址")
        .setDesc("用于逐图识别的 Ollama 基础地址，例如 http://127.0.0.1:11434。")
        .addText((text) => {
          text.setValue(this.plugin.settings.ollamaVisionBaseUrl).onChange(async (value) => {
            this.plugin.settings.ollamaVisionBaseUrl = value.trim() || DEFAULT_SETTINGS.ollamaVisionBaseUrl;
            await this.plugin.saveSettings();
          });
          text.inputEl.style.width = "100%";
        });

      new Setting(containerEl)
        .setName("汇总排版地址")
        .setDesc("用于最终汇总排版的 Ollama 基础地址，可以与图片识别地址不同。")
        .addText((text) => {
          text.setValue(this.plugin.settings.ollamaPolishBaseUrl).onChange(async (value) => {
            this.plugin.settings.ollamaPolishBaseUrl = value.trim() || DEFAULT_SETTINGS.ollamaPolishBaseUrl;
            await this.plugin.saveSettings();
          });
          text.inputEl.style.width = "100%";
        });

      new Setting(containerEl)
        .setName("图片识别模型")
        .setDesc("必须是支持视觉输入的 Ollama 模型。")
        .addText((text) => {
          text.setValue(this.plugin.settings.visionModel).onChange(async (value) => {
            this.plugin.settings.visionModel = value.trim() || DEFAULT_SETTINGS.visionModel;
            await this.plugin.saveSettings();
          });
          text.inputEl.style.width = "100%";
        });

      new Setting(containerEl)
        .setName("汇总排版模型")
        .setDesc("用于把逐图识别结果整理成连续笔记。")
        .addText((text) => {
          text.setValue(this.plugin.settings.polishModel).onChange(async (value) => {
            this.plugin.settings.polishModel = value.trim() || DEFAULT_SETTINGS.polishModel;
            await this.plugin.saveSettings();
          });
          text.inputEl.style.width = "100%";
        });
    } else {
      new Setting(containerEl)
        .setName("图片识别地址")
        .setDesc("用于逐图识别的 OpenAI 兼容地址，支持填到 /v1，也支持直接填完整 /chat/completions。")
        .addText((text) => {
          text.setValue(this.plugin.settings.openaiVisionBaseUrl).onChange(async (value) => {
            this.plugin.settings.openaiVisionBaseUrl = value.trim() || DEFAULT_SETTINGS.openaiVisionBaseUrl;
            await this.plugin.saveSettings();
          });
          text.inputEl.style.width = "100%";
        });

      new Setting(containerEl)
        .setName("汇总排版地址")
        .setDesc("用于最终汇总排版的 OpenAI 兼容地址，可以与图片识别地址不同。")
        .addText((text) => {
          text.setValue(this.plugin.settings.openaiPolishBaseUrl).onChange(async (value) => {
            this.plugin.settings.openaiPolishBaseUrl = value.trim() || DEFAULT_SETTINGS.openaiPolishBaseUrl;
            await this.plugin.saveSettings();
          });
          text.inputEl.style.width = "100%";
        });

      new Setting(containerEl)
        .setName("图片识别 API Key")
        .setDesc("用于图片识别地址。如果兼容接口不需要鉴权，可以留空。")
        .addText((text) => {
          text.setValue(this.plugin.settings.openaiVisionApiKey).onChange(async (value) => {
            this.plugin.settings.openaiVisionApiKey = value.trim();
            await this.plugin.saveSettings();
          });
          text.inputEl.type = "password";
          text.inputEl.style.width = "100%";
        });

      new Setting(containerEl)
        .setName("汇总排版 API Key")
        .setDesc("用于汇总排版地址。如果兼容接口不需要鉴权，可以留空。")
        .addText((text) => {
          text.setValue(this.plugin.settings.openaiPolishApiKey).onChange(async (value) => {
            this.plugin.settings.openaiPolishApiKey = value.trim();
            await this.plugin.saveSettings();
          });
          text.inputEl.type = "password";
          text.inputEl.style.width = "100%";
        });

      new Setting(containerEl)
        .setName("图片识别模型")
        .setDesc("必须是支持图像输入的兼容模型。")
        .addText((text) => {
          text.setValue(this.plugin.settings.openaiVisionModel).onChange(async (value) => {
            this.plugin.settings.openaiVisionModel = value.trim() || DEFAULT_SETTINGS.openaiVisionModel;
            await this.plugin.saveSettings();
          });
          text.inputEl.style.width = "100%";
        });

      new Setting(containerEl)
        .setName("汇总排版模型")
        .setDesc("用于把逐图识别结果整理成完整笔记。")
        .addText((text) => {
          text.setValue(this.plugin.settings.openaiPolishModel).onChange(async (value) => {
            this.plugin.settings.openaiPolishModel = value.trim() || DEFAULT_SETTINGS.openaiPolishModel;
            await this.plugin.saveSettings();
          });
          text.inputEl.style.width = "100%";
        });
    }

    containerEl.createEl("p", {
      text: "命令面板中提供了当前笔记、单个文件夹、批量任务三种入口；插件图标会先弹出处理方式选择面板。"
    });
  }
}

class ActionSelectionModal extends Modal {
  constructor(app, onSelect) {
    super(app);
    this.onSelect = onSelect;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h3", { text: "选择处理方式" });
    contentEl.createEl("p", {
      text: "可以直接处理当前笔记中的图片，也可以处理单个文件夹或混合批量任务。"
    });

    const actions = [
      {
        key: "current-note",
        title: "当前笔记",
        desc: "提取当前 Markdown 笔记中的图片，覆盖当前笔记并保留图片区。"
      },
      {
        key: "single-folder",
        title: "单个文件夹",
        desc: "扫描一个文件夹中的图片，生成整理后的笔记。"
      },
      {
        key: "batch-tasks",
        title: "批量任务",
        desc: "混合添加多个笔记与文件夹，按列表顺序依次处理。"
      },
      {
        key: "tree-selection",
        title: "树状选择",
        desc: "按 Vault 树状结构勾选文件夹和笔记，并把文件夹自动展开成最小图片文件夹任务。"
      }
    ];

    actions.forEach((action) => {
      const button = contentEl.createEl("button", { text: action.title });
      button.addClass("mod-cta");
      button.style.display = "block";
      button.style.width = "100%";
      button.style.marginBottom = "8px";
      button.addEventListener("click", async () => {
        this.close();
        await this.onSelect(action.key);
      });

      const desc = contentEl.createEl("p", { text: action.desc });
      desc.style.marginTop = "0";
      desc.style.marginBottom = "14px";
      desc.style.opacity = "0.8";
    });
  }

  onClose() {
    this.contentEl.empty();
  }
}

class FolderPathInputModal extends Modal {
  constructor(app, defaultPath, onSubmit) {
    super(app);
    this.defaultPath = defaultPath;
    this.onSubmit = onSubmit;
    this.didResolve = false;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h3", { text: "输入文件夹路径" });
    if (this.defaultPath) {
      contentEl.createEl("p", { text: `默认路径：${this.defaultPath}` });
    }

    const input = contentEl.createEl("input", {
      type: "text",
      placeholder: "输入 Vault 内文件夹路径，回车确认"
    });
    input.style.width = "100%";
    input.value = this.defaultPath || "";
    window.setTimeout(() => input.focus(), 0);

    const submit = () => {
      this.didResolve = true;
      this.onSubmit((input.value || "").trim());
      this.close();
    };

    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        submit();
      }
    });

    const actions = contentEl.createDiv();
    actions.style.display = "flex";
    actions.style.justifyContent = "flex-end";
    actions.style.gap = "8px";
    actions.style.marginTop = "12px";

    const cancelBtn = actions.createEl("button", { text: "取消" });
    cancelBtn.addEventListener("click", () => this.close());

    const submitBtn = actions.createEl("button", { text: "确认" });
    submitBtn.addClass("mod-cta");
    submitBtn.addEventListener("click", submit);
  }

  onClose() {
    this.contentEl.empty();
    if (!this.didResolve) {
      this.didResolve = true;
      this.onSubmit(null);
    }
  }
}

class TreeTaskInputModal extends Modal {
  constructor(app, initialExpandedPaths, onSubmit) {
    super(app);
    this.onSubmit = onSubmit;
    this.didResolve = false;
    this.selectedKeys = new Set();
    this.expandedPaths = new Set(initialExpandedPaths || []);
    this.searchInput = null;
    this.treeEl = null;
    this.countEl = null;
    this.rootFolder = null;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();

    this.rootFolder = this.app.vault.getRoot();

    contentEl.createEl("h3", { text: "树状选择" });
    contentEl.createEl("p", {
      text: "按 Vault 目录树勾选文件夹或 Markdown 笔记。勾选文件夹时会递归展开，并只处理最小图片文件夹。"
    });

    this.searchInput = contentEl.createEl("input", {
      type: "text",
      placeholder: "搜索文件夹或笔记路径"
    });
    this.searchInput.style.width = "100%";
    this.searchInput.style.marginBottom = "12px";
    this.searchInput.addEventListener("input", () => this.renderTree());
    window.setTimeout(() => this.searchInput && this.searchInput.focus(), 0);

    this.treeEl = contentEl.createDiv();
    this.treeEl.style.border = "1px solid var(--background-modifier-border)";
    this.treeEl.style.borderRadius = "8px";
    this.treeEl.style.padding = "8px";
    this.treeEl.style.maxHeight = "360px";
    this.treeEl.style.overflowY = "auto";

    this.countEl = contentEl.createEl("p", { text: "已选择 0 项" });
    this.countEl.style.marginTop = "12px";
    this.countEl.style.marginBottom = "0";

    const actions = contentEl.createDiv();
    actions.style.display = "flex";
    actions.style.justifyContent = "flex-end";
    actions.style.gap = "8px";
    actions.style.marginTop = "16px";

    const cancelBtn = actions.createEl("button", { text: "取消" });
    cancelBtn.addEventListener("click", () => this.close());

    const submitBtn = actions.createEl("button", { text: "开始处理" });
    submitBtn.addClass("mod-cta");
    submitBtn.addEventListener("click", () => {
      const entries = this.getSelectedEntries();
      if (!entries.length) {
        new Notice("请至少勾选一个文件夹或笔记。");
        return;
      }
      this.didResolve = true;
      this.onSubmit({
        entries,
        expandedPaths: [...this.expandedPaths]
      });
      this.close();
    });

    this.renderTree();
  }

  renderTree() {
    if (!this.treeEl || !this.rootFolder) {
      return;
    }

    this.treeEl.empty();
    const keyword = (this.searchInput?.value || "").trim().toLowerCase();
    const hasVisibleNodes = this.renderFolderChildren(this.treeEl, this.rootFolder, 0, keyword);

    if (!hasVisibleNodes) {
      const empty = this.treeEl.createEl("p", { text: keyword ? "没有匹配的文件夹或笔记。" : "当前 Vault 中没有可选节点。" });
      empty.style.margin = "0";
      empty.style.opacity = "0.7";
    }

    this.updateSelectedCount();
  }

  renderFolderChildren(parentEl, folder, depth, keyword) {
    let rendered = false;

    this.getChildFolders(folder).forEach((childFolder) => {
      if (this.renderFolderNode(parentEl, childFolder, depth, keyword)) {
        rendered = true;
      }
    });

    this.getMarkdownFilesInFolder(folder).forEach((file) => {
      if (this.renderNoteNode(parentEl, file, depth, keyword)) {
        rendered = true;
      }
    });

    return rendered;
  }

  renderFolderNode(parentEl, folder, depth, keyword) {
    if (keyword && !this.folderMatchesKeyword(folder, keyword)) {
      return false;
    }

    const row = parentEl.createDiv();
    row.style.display = "grid";
    row.style.gridTemplateColumns = "20px 20px 1fr";
    row.style.gap = "8px";
    row.style.alignItems = "start";
    row.style.padding = "4px 0";
    row.style.paddingLeft = `${depth * 18}px`;

    const toggle = row.createEl("button", {
      text: this.shouldExpandFolder(folder, keyword) ? "▾" : "▸"
    });
    toggle.style.padding = "0";
    toggle.style.border = "none";
    toggle.style.background = "transparent";
    toggle.style.cursor = "pointer";
    toggle.style.width = "20px";
    toggle.style.minHeight = "24px";
    toggle.addEventListener("click", () => {
      if (this.expandedPaths.has(folder.path)) {
        this.expandedPaths.delete(folder.path);
      } else {
        this.expandedPaths.add(folder.path);
      }
      this.renderTree();
    });

    const checkbox = row.createEl("input", { type: "checkbox" });
    checkbox.checked = this.selectedKeys.has(this.entryKey({ kind: "folder", path: folder.path }));
    checkbox.style.marginTop = "4px";
    checkbox.addEventListener("change", () => {
      this.toggleSelection({ kind: "folder", path: folder.path });
    });

    const meta = row.createDiv();
    meta.style.cursor = "pointer";
    meta.addEventListener("click", () => {
      checkbox.checked = !checkbox.checked;
      this.toggleSelection({ kind: "folder", path: folder.path }, checkbox.checked);
    });

    const title = meta.createEl("div", { text: folder.name || "/" });
    title.style.fontWeight = "600";
    const path = meta.createEl("div", { text: folder.path || "/" });
    path.style.opacity = "0.75";
    path.style.wordBreak = "break-all";

    if (this.shouldExpandFolder(folder, keyword)) {
      this.renderFolderChildren(parentEl, folder, depth + 1, keyword);
    }

    return true;
  }

  renderNoteNode(parentEl, file, depth, keyword) {
    if (keyword && !this.noteMatchesKeyword(file, keyword)) {
      return false;
    }

    const row = parentEl.createEl("label");
    row.style.display = "grid";
    row.style.gridTemplateColumns = "20px 20px 1fr";
    row.style.gap = "8px";
    row.style.alignItems = "start";
    row.style.padding = "4px 0";
    row.style.paddingLeft = `${depth * 18}px`;
    row.style.cursor = "pointer";

    row.createDiv();

    const checkbox = row.createEl("input", { type: "checkbox" });
    checkbox.checked = this.selectedKeys.has(this.entryKey({ kind: "note", path: file.path }));
    checkbox.style.marginTop = "4px";
    checkbox.addEventListener("change", () => {
      this.toggleSelection({ kind: "note", path: file.path }, checkbox.checked);
    });

    const meta = row.createDiv();
    const title = meta.createEl("div", { text: file.basename });
    title.style.fontWeight = "600";
    const path = meta.createEl("div", { text: file.path });
    path.style.opacity = "0.75";
    path.style.wordBreak = "break-all";

    return true;
  }

  shouldExpandFolder(folder, keyword) {
    if (keyword) {
      return true;
    }
    return this.expandedPaths.has(folder.path);
  }

  folderMatchesKeyword(folder, keyword) {
    if (this.selfMatchesKeyword(folder.name, folder.path, keyword)) {
      return true;
    }

    if (this.getMarkdownFilesInFolder(folder).some((file) => this.noteMatchesKeyword(file, keyword))) {
      return true;
    }

    return this.getChildFolders(folder).some((childFolder) => this.folderMatchesKeyword(childFolder, keyword));
  }

  noteMatchesKeyword(file, keyword) {
    return this.selfMatchesKeyword(file.basename, file.path, keyword);
  }

  selfMatchesKeyword(title, path, keyword) {
    return String(title || "").toLowerCase().includes(keyword) || String(path || "").toLowerCase().includes(keyword);
  }

  getChildFolders(folder) {
    return folder.children
      .filter((item) => item instanceof TFolder)
      .sort((a, b) => a.path.localeCompare(b.path, "zh-CN", { numeric: true, sensitivity: "base" }));
  }

  getMarkdownFilesInFolder(folder) {
    return folder.children
      .filter((item) => item instanceof TFile && item.extension === "md")
      .sort((a, b) => a.path.localeCompare(b.path, "zh-CN", { numeric: true, sensitivity: "base" }));
  }

  toggleSelection(entry, forceChecked) {
    const key = this.entryKey(entry);
    const shouldSelect = forceChecked === undefined ? !this.selectedKeys.has(key) : forceChecked;
    if (shouldSelect) {
      this.selectedKeys.add(key);
    } else {
      this.selectedKeys.delete(key);
    }
    this.updateSelectedCount();
  }

  entryKey(entry) {
    return `${entry.kind}:${entry.path}`;
  }

  getSelectedEntries() {
    const ordered = [];
    if (this.rootFolder) {
      this.collectSelectedEntriesFromFolder(this.rootFolder, ordered);
    }
    return ordered;
  }

  collectSelectedEntriesFromFolder(folder, ordered) {
    this.getChildFolders(folder).forEach((childFolder) => {
      const folderEntry = { kind: "folder", path: childFolder.path };
      if (this.selectedKeys.has(this.entryKey(folderEntry))) {
        ordered.push(folderEntry);
      }
      this.collectSelectedEntriesFromFolder(childFolder, ordered);
    });

    this.getMarkdownFilesInFolder(folder).forEach((file) => {
      const noteEntry = { kind: "note", path: file.path };
      if (this.selectedKeys.has(this.entryKey(noteEntry))) {
        ordered.push(noteEntry);
      }
    });
  }

  updateSelectedCount() {
    if (this.countEl) {
      this.countEl.setText(`已选择 ${this.selectedKeys.size} 项`);
    }
  }

  onClose() {
    this.contentEl.empty();
    if (!this.didResolve) {
      this.didResolve = true;
      this.onSubmit({
        entries: null,
        expandedPaths: [...this.expandedPaths]
      });
    }
  }
}

class BatchTaskInputModal extends Modal {
  constructor(app, onSubmit) {
    super(app);
    this.onSubmit = onSubmit;
    this.didResolve = false;
    this.selectedKeys = new Set();
    this.listRefs = {};
    this.searchInput = null;
    this.countEl = null;
    this.noteItems = [];
    this.folderItems = [];
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();

    this.noteItems = this.app.vault
      .getMarkdownFiles()
      .map((file) => ({ kind: "note", path: file.path, title: file.basename }))
      .sort((a, b) => a.path.localeCompare(b.path, "zh-CN", { sensitivity: "base", numeric: true }));

    this.folderItems = this.app.vault
      .getAllLoadedFiles()
      .filter((item) => item instanceof TFolder && item.path)
      .map((folder) => ({ kind: "folder", path: folder.path, title: folder.name }))
      .sort((a, b) => a.path.localeCompare(b.path, "zh-CN", { sensitivity: "base", numeric: true }));

    contentEl.createEl("h3", { text: "批量任务选择" });
    contentEl.createEl("p", {
      text: "搜索并选择要处理的笔记和文件夹，已选任务将按列表顺序依次执行。"
    });

    this.searchInput = contentEl.createEl("input", {
      type: "text",
      placeholder: "输入关键字过滤..."
    });
    this.searchInput.style.width = "100%";
    this.searchInput.style.marginBottom = "12px";
    this.searchInput.addEventListener("input", () => this.renderLists());
    window.setTimeout(() => this.searchInput && this.searchInput.focus(), 0);

    const columns = contentEl.createDiv();
    columns.style.display = "grid";
    columns.style.gridTemplateColumns = "1fr 1fr";
    columns.style.gap = "12px";
    columns.style.alignItems = "start";

    this.listRefs.notes = this.buildColumn(columns, "笔记", "无匹配的笔记");
    this.listRefs.folders = this.buildColumn(columns, "文件夹", "无匹配的文件夹");

    this.countEl = contentEl.createEl("p", { text: "已选 0 项" });
    this.countEl.style.marginTop = "12px";
    this.countEl.style.marginBottom = "0";

    const actions = contentEl.createDiv();
    actions.style.display = "flex";
    actions.style.justifyContent = "flex-end";
    actions.style.gap = "8px";
    actions.style.marginTop = "16px";

    const cancelBtn = actions.createEl("button", { text: "取消" });
    cancelBtn.addEventListener("click", () => this.close());

    const submitBtn = actions.createEl("button", { text: "确认选择" });
    submitBtn.addClass("mod-cta");
    submitBtn.addEventListener("click", () => {
      const entries = this.getSelectedEntries();
      if (!entries.length) {
        new Notice("请至少选择一项任务。");
        return;
      }
      this.didResolve = true;
      this.onSubmit(entries);
      this.close();
    });

    this.renderLists();
  }

  buildColumn(parent, title, emptyText) {
    const wrapper = parent.createDiv();
    wrapper.style.display = "flex";
    wrapper.style.flexDirection = "column";
    wrapper.style.minWidth = "0";

    const header = wrapper.createEl("div", { text: title });
    header.style.fontWeight = "600";
    header.style.marginBottom = "8px";

    const list = wrapper.createDiv();
    list.style.border = "1px solid var(--background-modifier-border)";
    list.style.borderRadius = "8px";
    list.style.padding = "8px";
    list.style.maxHeight = "320px";
    list.style.overflowY = "auto";
    list.style.display = "flex";
    list.style.flexDirection = "column";
    list.style.gap = "6px";

    return { list, emptyText };
  }

  renderLists() {
    const keyword = (this.searchInput?.value || "").trim().toLowerCase();
    this.renderList(this.listRefs.notes, this.noteItems, keyword);
    this.renderList(this.listRefs.folders, this.folderItems, keyword);
    this.updateSelectedCount();
  }

  renderList(ref, items, keyword) {
    if (!ref) {
      return;
    }

    ref.list.empty();
    const filtered = items.filter((item) => this.matchesKeyword(item, keyword));

    if (!filtered.length) {
      const empty = ref.list.createEl("p", { text: ref.emptyText });
      empty.style.opacity = "0.7";
      empty.style.margin = "0";
      return;
    }

    filtered.forEach((item) => {
      const key = this.entryKey(item);
      const row = ref.list.createEl("label");
      row.style.display = "grid";
      row.style.gridTemplateColumns = "20px 1fr";
      row.style.gap = "8px";
      row.style.alignItems = "start";
      row.style.padding = "6px 4px";
      row.style.borderRadius = "6px";
      row.style.cursor = "pointer";

      const checkbox = row.createEl("input", { type: "checkbox" });
      checkbox.checked = this.selectedKeys.has(key);
      checkbox.addEventListener("change", () => {
        if (checkbox.checked) {
          this.selectedKeys.add(key);
        } else {
          this.selectedKeys.delete(key);
        }
        this.updateSelectedCount();
      });

      const meta = row.createDiv();
      const title = meta.createEl("div", { text: item.title });
      title.style.fontWeight = "600";
      const path = meta.createEl("div", { text: item.path });
      path.style.opacity = "0.75";
      path.style.wordBreak = "break-all";
    });
  }

  matchesKeyword(item, keyword) {
    if (!keyword) {
      return true;
    }
    return item.title.toLowerCase().includes(keyword) || item.path.toLowerCase().includes(keyword);
  }

  entryKey(item) {
    return item.kind + ":" + item.path;
  }

  getSelectedEntries() {
    const ordered = [...this.noteItems, ...this.folderItems];
    return ordered.filter((item) => this.selectedKeys.has(this.entryKey(item)));
  }

  updateSelectedCount() {
    if (this.countEl) {
      this.countEl.setText(`?? ${this.selectedKeys.size} ?`);
    }
  }

  onClose() {
    this.contentEl.empty();
    if (!this.didResolve) {
      this.didResolve = true;
      this.onSubmit(null);
    }
  }
}
