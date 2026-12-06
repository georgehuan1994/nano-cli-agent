import { Box, type Key, Text, useInput } from "ink";
import { type ReactElement, type RefObject, useRef, useState } from "react";

import { deduplicateInputHistory, readInputHistory } from "../inputHistory.js";
import type { TState } from "../types.js";

interface IInputProps {
	/** 提交非空输入的回调 */
	onSubmit: (value: string) => void;
	/** 在运行期间取消当前轮次 */
	onCancel: () => void;
	/** 当前是否禁止输入 */
	disabled: boolean;
}

interface IInputDraft {
	/** 当前编辑的文本 */
	value: string;
	/** 光标在文本中的 UTF-16 偏移 */
	cursor: number;
}

interface IInputHistory {
	/** 项目历史和本会话已提交的输入，按提交顺序保存 */
	entries: string[];
	/** 当前历史位置，等于记录数时表示正在编辑新草稿 */
	position: number;
	/** 回翻历史前的未提交草稿及其光标位置 */
	unsent: IInputDraft;
}

const segmenter: Intl.Segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const emptyDraft: IInputDraft = { value: "", cursor: 0 };

/**
 * 处理终端输入和项目内的输入历史
 * @param props 提交回调与禁用状态
 */
export function Input({ onSubmit, onCancel, disabled }: IInputProps): ReactElement | undefined {
	const [draft, setDraft]: TState<IInputDraft> = useState(emptyDraft);
	// Terminal input events can arrive before React commits the updated draft.
	const latestDraft: RefObject<IInputDraft> = useRef(draft);
	const historyRef: RefObject<IInputHistory | undefined> = useRef<IInputHistory>(undefined);
	if (historyRef.current === undefined) {
		const entries: string[] = readInputHistory();
		historyRef.current = { entries, position: entries.length, unsent: emptyDraft };
	}

	const history: IInputHistory = historyRef.current;

	/**
	 * 同步更新待渲染草稿和按键处理使用的草稿
	 * @param value 草稿文本
	 * @param cursor 光标位置
	 */
	function update(value: string, cursor: number): void {
		latestDraft.current = { value, cursor };
		setDraft(latestDraft.current);
	}

	/**
	 * 回翻历史或恢复尚未发送的草稿
	 * @param offset 负值翻到更早的输入，正值翻到更新的输入
	 */
	function moveHistory(offset: -1 | 1): void {
		const { entries, position }: IInputHistory = history;
		const nextPosition: number = Math.min(entries.length, Math.max(0, position + offset));
		if (nextPosition === position) {
			return;
		}

		if (position === entries.length) {
			history.unsent = latestDraft.current;
		}

		history.position = nextPosition;
		const entry: string | undefined = entries[nextPosition];
		if (entry === undefined) {
			update(history.unsent.value, history.unsent.cursor);
		} else {
			update(entry, entry.length);
		}
	}

	/**
	 * 处理输入编辑、提交和历史导航按键
	 * @param input 按键产生的文本
	 * @param key Ink 解析出的按键和修饰键
	 */
	function handleInput(input: string, key: Key): void {
		if (disabled) {
			if (key.escape) {
				onCancel();
			}

			return;
		}

		const { value, cursor }: IInputDraft = latestDraft.current;
		if (key.return || input === "\n") {
			if (value.trim() !== "") {
				history.entries = deduplicateInputHistory([...history.entries, value]);
				history.position = history.entries.length;
				history.unsent = emptyDraft;
				update("", 0);
				onSubmit(value);
			}

			return;
		}

		if (key.upArrow || key.downArrow) {
			moveHistory(key.upArrow ? -1 : 1);
			return;
		}

		const segments: Intl.Segments = segmenter.segment(value);
		const previous: number = segments.containing(cursor - 1)?.index ?? 0;
		const next: number = cursor + (segments.containing(cursor)?.segment.length ?? 0);

		if (key.leftArrow) {
			update(value, previous);
		} else if (key.rightArrow) {
			update(value, next);
		} else if (key.home) {
			update(value, 0);
		} else if (key.end) {
			update(value, value.length);
		} else if (key.ctrl && input === "d") {
			update(value.slice(0, cursor) + value.slice(next), cursor);
		} else if (key.backspace || key.delete) {
			// Ink 6 reports Backspace as Delete in terminals that send DEL.
			update(value.slice(0, previous) + value.slice(cursor), previous);
		} else if (input !== "" && !key.ctrl && !key.meta && !key.tab) {
			const text: string = input.replace(/\r\n?/g, "\n");
			const updated: string = value.slice(0, cursor) + text + value.slice(cursor);
			const insertionEnd: number = cursor + text.length;
			const following: Intl.SegmentData | undefined = segmenter.segment(updated).containing(insertionEnd);
			const newCursor: number =
				following && following.index < insertionEnd ? following.index + following.segment.length : insertionEnd;
			update(updated, newCursor);
		}
	}

	useInput(handleInput);

	if (disabled) {
		return undefined;
	}

	const { value, cursor }: IInputDraft = draft;
	const current: string = segmenter.segment(value).containing(cursor)?.segment ?? "";
	return (
		<Box gap={1} marginTop={1}>
			<Text bold color="cyan">
				❯
			</Text>
			<Text>
				{value.slice(0, cursor)}
				<Text inverse>{current === "" ? " " : current}</Text>
				{value.slice(cursor + current.length)}
			</Text>
		</Box>
	);
}
