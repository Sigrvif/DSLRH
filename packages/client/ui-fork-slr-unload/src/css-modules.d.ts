declare module '*.module.css' {
  /** The generated class names of one CSS module. */
  const classes: Readonly<Record<string, string>>
  export default classes
}
