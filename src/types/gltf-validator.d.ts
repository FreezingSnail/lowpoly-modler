/** Minimal typing for the Khronos glTF validator used by export tests. */
declare module 'gltf-validator' {
  export interface ValidationIssue {
    code: string
    message: string
    severity: number
    pointer?: string
  }

  export interface ValidationReport {
    issues: {
      numErrors: number
      numWarnings: number
      numInfos: number
      numHints: number
      messages: ValidationIssue[]
    }
  }

  export interface ValidationOptions {
    maxIssues?: number
    ignoredIssues?: string[]
    severityOverrides?: Record<string, number>
  }

  const validator: {
    validateBytes(
      data: Uint8Array,
      options?: ValidationOptions,
    ): Promise<ValidationReport>
  }

  export default validator
}
