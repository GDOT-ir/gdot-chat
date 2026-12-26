using Microsoft.AspNetCore.Mvc.ApplicationParts;
using Microsoft.AspNetCore.Mvc.Controllers;

namespace GdotChat.Api.Controllers;

/// <summary>
/// SEC-68: removes <see cref="TestHooksController"/> from MVC controller discovery
/// whenever test hooks are disabled (anything outside Testing + GDOT_TEST_HOOKS=1).
/// This ensures no test route is registered, validated, or exposed in production.
/// </summary>
public sealed class ExcludeTestHooksControllerFeatureProvider : IApplicationFeatureProvider<ControllerFeature>
{
    public void PopulateFeature(IEnumerable<ApplicationPart> parts, ControllerFeature feature)
    {
        for (var i = feature.Controllers.Count - 1; i >= 0; i--)
        {
            if (feature.Controllers[i].AsType() == typeof(TestHooksController))
            {
                feature.Controllers.RemoveAt(i);
            }
        }
    }
}
