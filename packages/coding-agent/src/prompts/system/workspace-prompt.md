{% if (includeWorkspaceTree and workspaceTree.rendered) or additionalWorkspaceRoots or activeRepoContext %}
<workspace-context>
{% if includeWorkspaceTree and workspaceTree.rendered %}
<workspace-tree>
Working-directory layout: newest mtime first; depth ≤ 3.
{{workspaceTree.rendered}}
{% if workspaceTree.truncated and "glob" in tools and "read" in tools %}
Some entries elided to shorten tree — use `{{toolRefs.glob}}`/`{{toolRefs.read}}` to drill in.
{% endif %}
</workspace-tree>
{% endif %}
{% if additionalWorkspaceRoots %}
<workspace-roots>
{% set pathTools %}
{% for name in ["read", "grep", "glob", "edit"] if name in tools sep "/" %}`{{ toolRefs[name] }}`{% endfor %}
{% endset %}
Additional workspace directories. This CURRENT workspace state supersedes workspace changes mentioned earlier in the conversation.
{% if pathTools %}Use absolute paths under these roots to {{ pathTools }}. {% endif %}Manage with `/add-dir` and `/remove-dir`; `/dirs` lists them.
{% for workspace_root in additionalWorkspaceRoots %}
- {{ workspace_root }}
{% endfor %}
</workspace-roots>
{% endif %}
{% if activeRepoContext %}
{{activeRepoContext}}
{% endif %}
</workspace-context>
{% endif %}
