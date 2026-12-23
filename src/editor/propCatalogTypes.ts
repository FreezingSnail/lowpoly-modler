export type PropEntry = {
  id: string
  name: string
  category: string
  tags: string[]
  thumbnail?: string
  source: 'original' | 'project-template' | 'user-approved'
  permission: 'original' | 'project-template' | 'user-approved'
}
