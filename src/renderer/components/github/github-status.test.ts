import { describe, expect, it } from 'vitest'
import { githubAvatarUrl, githubProfileUrl } from './github-status'

describe('githubAvatarUrl', () => {
  it('loads a github.com user avatar at twice the drawn size', () => {
    expect(githubAvatarUrl('ana', 'github.com', 20)).toBe(
      'https://avatars.githubusercontent.com/ana?s=40&v=4'
    )
  })

  it("loads nothing for a bot: its login without [bot] is another account's", () => {
    expect(githubAvatarUrl('renovate[bot]', 'github.com', 20)).toBeNull()
  })

  it('sends no Enterprise login to the public avatar CDN', () => {
    expect(githubAvatarUrl('ana', 'git.corp.example', 20)).toBeNull()
  })

  it('loads nothing for an empty (deleted) login', () => {
    expect(githubAvatarUrl('', 'github.com', 20)).toBeNull()
  })
})

describe('githubProfileUrl', () => {
  it('links github.com users and apps', () => {
    expect(githubProfileUrl('ana')).toBe('https://github.com/ana')
    expect(githubProfileUrl('dependabot[bot]')).toBe('https://github.com/apps/dependabot')
  })

  it('links an Enterprise user on their own host, and an Enterprise bot nowhere', () => {
    expect(githubProfileUrl('ana', 'git.corp.example')).toBe('https://git.corp.example/ana')
    expect(githubProfileUrl('ci[bot]', 'git.corp.example')).toBeNull()
  })
})
