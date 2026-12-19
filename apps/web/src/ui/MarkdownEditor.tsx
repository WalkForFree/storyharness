import CodeMirror from '@uiw/react-codemirror';
import { markdown } from '@codemirror/lang-markdown';

export default function MarkdownEditor({ value }: { value: string }) {
  return <CodeMirror value={value} extensions={[markdown()]} editable={false} basicSetup={{ lineNumbers: false, foldGutter: false }}/>;
}
