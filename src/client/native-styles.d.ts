declare module 'dsh-gpt-adapter/native-settings-styles' {
  const styles: Record<
    | 'customized'
    | 'customizedSummary'
    | 'customizedBody'
    | 'rowHead'
    | 'rowName'
    | 'rowActions'
    | 'advancedHint'
    | 'field'
    | 'fieldLabel'
    | 'input'
    | 'editorActions'
    | 'error',
    string
  >
  export const panelCss: string
  export default styles
}
