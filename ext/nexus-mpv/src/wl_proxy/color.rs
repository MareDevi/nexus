//! Track the encoding mpv actually submits. An HDR source may already have been
//! tone-mapped to SDR by gpu-next. Only GTK's visible surface presents the frame.
use std::cell::Cell;
use std::rc::Rc;

use wl_proxy::object::ObjectUtils;
use wl_proxy::protocols::color_management_v1::wp_color_management_surface_v1::{
    WpColorManagementSurfaceV1, WpColorManagementSurfaceV1Handler,
};
use wl_proxy::protocols::color_management_v1::wp_color_manager_v1::{
    WpColorManagerV1, WpColorManagerV1Handler, WpColorManagerV1Primaries,
    WpColorManagerV1RenderIntent, WpColorManagerV1TransferFunction,
};
use wl_proxy::protocols::color_management_v1::wp_image_description_creator_params_v1::{
    WpImageDescriptionCreatorParamsV1, WpImageDescriptionCreatorParamsV1Handler,
};
use wl_proxy::protocols::color_management_v1::wp_image_description_v1::{
    WpImageDescriptionV1, WpImageDescriptionV1Handler,
};
use wl_proxy::protocols::wayland::wl_surface::WlSurface;

use super::surface::SurfaceHandler;

pub(super) struct ColorManager;

impl WpColorManagerV1Handler for ColorManager {
    fn handle_create_parametric_creator(
        &mut self,
        manager: &Rc<WpColorManagerV1>,
        creator: &Rc<WpImageDescriptionCreatorParamsV1>,
    ) {
        manager.send_create_parametric_creator(creator);
        creator.set_handler(Encoding::default());
    }

    fn handle_get_surface(
        &mut self,
        manager: &Rc<WpColorManagerV1>,
        id: &Rc<WpColorManagementSurfaceV1>,
        surface: &Rc<WlSurface>,
    ) {
        manager.send_get_surface(id, surface);
        if let Ok(handler) = surface.try_get_handler_ref::<SurfaceHandler>() {
            id.set_handler(ColorSurface(Rc::clone(&handler.rec2100_pq)));
        }
    }
}

#[derive(Default)]
struct Encoding {
    bt2020: bool,
    pq: bool,
}

impl WpImageDescriptionCreatorParamsV1Handler for Encoding {
    fn handle_set_primaries_named(
        &mut self,
        creator: &Rc<WpImageDescriptionCreatorParamsV1>,
        primaries: WpColorManagerV1Primaries,
    ) {
        self.bt2020 = primaries == WpColorManagerV1Primaries::BT2020;
        creator.send_set_primaries_named(primaries);
    }

    fn handle_set_tf_named(
        &mut self,
        creator: &Rc<WpImageDescriptionCreatorParamsV1>,
        tf: WpColorManagerV1TransferFunction,
    ) {
        self.pq = tf == WpColorManagerV1TransferFunction::ST2084_PQ;
        creator.send_set_tf_named(tf);
    }

    fn handle_create(
        &mut self,
        creator: &Rc<WpImageDescriptionCreatorParamsV1>,
        description: &Rc<WpImageDescriptionV1>,
    ) {
        description.set_handler(ImageDescription(self.bt2020 && self.pq));
        creator.send_create(description);
    }
}

struct ImageDescription(bool);
impl WpImageDescriptionV1Handler for ImageDescription {}

struct ColorSurface(Rc<Cell<bool>>);

impl WpColorManagementSurfaceV1Handler for ColorSurface {
    fn handle_set_image_description(
        &mut self,
        surface: &Rc<WpColorManagementSurfaceV1>,
        description: &Rc<WpImageDescriptionV1>,
        intent: WpColorManagerV1RenderIntent,
    ) {
        self.0.set(
            description
                .try_get_handler_ref::<ImageDescription>()
                .is_ok_and(|d| d.0),
        );
        surface.send_set_image_description(description, intent);
    }

    fn handle_unset_image_description(&mut self, surface: &Rc<WpColorManagementSurfaceV1>) {
        self.0.set(false);
        surface.send_unset_image_description();
    }

    fn handle_destroy(&mut self, surface: &Rc<WpColorManagementSurfaceV1>) {
        self.0.set(false);
        surface.send_destroy();
    }
}
