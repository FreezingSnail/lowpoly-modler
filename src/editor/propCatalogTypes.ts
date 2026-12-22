export type PropEntry = {
  id: string
  name: string
  category: string
  tags: string[]
  thumbnail?: string
  source: 'original' | 'project-template'
  permission: 'original' | 'project-template'
}
